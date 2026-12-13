import { computeRouteFingerprint } from './fingerprint.js';
import type { Detection, DetectionOrigin, ErrorCategory } from './types.js';

// 21 3절: 감지 대상·제외 대상. 서버 코드는 오류를 4개 분류로 던지고, 분류하지 않은 예외는 `InternalError`다.

export class InternalError extends Error {
  override name = 'InternalError';
}
export class ExternalError extends Error {
  override name = 'ExternalError';
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }
}
export class ConfigError extends Error {
  override name = 'ConfigError';
}
export class CapacityError extends Error {
  override name = 'CapacityError';
}

const NETWORK_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EPIPE',
  'ECONNABORTED',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_SOCKET',
]);
const CAPACITY_CODES = new Set(['ENOSPC', 'SQLITE_FULL', 'EMFILE', 'ENOMEM']);
const CONFIG_CODES = new Set(['EACCES', 'EPERM']);
const CODE_ERROR_NAMES = new Set(['TypeError', 'ReferenceError', 'RangeError', 'SyntaxError']);

/** 예외를 4개 분류(+정상 거부)로 나눈다. 분류하지 않은 예외는 `internal`. */
export function classifyError(err: unknown): ErrorCategory {
  if (err instanceof InternalError) return 'internal';
  if (err instanceof ExternalError) return 'external';
  if (err instanceof ConfigError) return 'config';
  if (err instanceof CapacityError) return 'capacity';
  if (typeof err === 'object' && err !== null) {
    const e = err as { code?: unknown; statusCode?: unknown; name?: unknown; syscall?: unknown };
    const code = typeof e.code === 'string' ? e.code : '';
    if (CAPACITY_CODES.has(code)) return 'capacity';
    if (NETWORK_CODES.has(code)) return 'external';
    if (code === 'ENOENT' && typeof e.syscall === 'string' && e.syscall.startsWith('spawn')) {
      return 'config';
    }
    if (CONFIG_CODES.has(code)) return 'config';
    if (typeof e.statusCode === 'number' && e.statusCode >= 400 && e.statusCode < 500) {
      return 'rejection';
    }
    if (e.name === 'ZodError' || e.name === 'ApiError' || e.name === 'ServiceError') {
      return 'rejection';
    }
  }
  return 'internal';
}

export type EvaluateResult = { detect: true } | { detect: false; reason: string };

const EXCLUDED_ORIGINS: Partial<Record<DetectionOrigin, string>> = {
  target_project: '대상 프로젝트의 실패',
  usage_limit: '사용량 한도',
  resource_limit: '자원·용량 한도',
  config_env: '설정·환경 오류',
  normal_reject: '정상 거부',
};

/**
 * 21 3.2절: 제외 대상이면 티켓을 만들지 않는다. 외부 호출의 응답을 처리하다 난 코드 오류
 * (`TypeError` 등)는 `InternalError`이므로 감지 대상이다.
 */
export function evaluateDetection(d: Detection, err?: unknown): EvaluateResult {
  const origin = d.origin ?? 'server';
  const ex = EXCLUDED_ORIGINS[origin];
  if (ex) return { detect: false, reason: ex };
  if (err !== undefined) {
    const cat = classifyError(err);
    const isCodeError =
      typeof err === 'object' && err !== null && CODE_ERROR_NAMES.has((err as Error).name);
    if (cat === 'rejection') return { detect: false, reason: '정상 거부' };
    if (cat === 'capacity') return { detect: false, reason: '자원·용량 한도' };
    if (cat === 'config') return { detect: false, reason: '설정·환경 오류' };
    if (cat === 'external' && !isCodeError) return { detect: false, reason: '외부 서비스 장애' };
  }
  if (origin === 'external_service') {
    const code = d.errorClass;
    if (!CODE_ERROR_NAMES.has(code)) return { detect: false, reason: '외부 서비스 장애' };
  }
  return { detect: true };
}

// ---- DET-5: API 5xx 급증 ----

export const DET5_WINDOW_MS = 5 * 60_000;
export const DET5_THRESHOLD = 10;

interface Hit5 {
  at: number;
  errorClass: string;
  requestId?: string | undefined;
}

export interface Http5xxEvent {
  at: number;
  method: string;
  /** 경로 템플릿(`/api/v1/tickets/:ticket`) */
  route: string;
  status: number;
  errorClass: string;
  requestId?: string | undefined;
  /** 계정 없음의 503 */
  noAccount?: boolean | undefined;
}

/** 5분 창에서 5xx가 10건 이상이면 한 번 알린다. `/healthz`·계정 없음의 503은 제외. */
export class Http5xxTracker {
  private readonly hits = new Map<string, Hit5[]>();
  /** 마지막으로 알린 시각(같은 경로 창 안에서 한 번만) */
  private readonly alerted = new Map<string, number>();

  record(e: Http5xxEvent): Detection | null {
    if (e.status < 500 || e.status > 599) return null;
    if (e.route === '/healthz' || e.route.endsWith('/healthz')) return null;
    if (e.status === 503 && e.noAccount) return null;
    const key = `${e.method.toUpperCase()} ${e.route}`;
    const list = (this.hits.get(key) ?? []).filter((h) => e.at - h.at < DET5_WINDOW_MS);
    list.push({ at: e.at, errorClass: e.errorClass, requestId: e.requestId });
    this.hits.set(key, list);
    // 경로별이 아니라 "5분 창 전체에서 10건"이므로 전체 합계도 본다.
    const total = this.totalIn(e.at);
    if (total < DET5_THRESHOLD) return null;
    const last = this.alerted.get('*');
    if (last !== undefined && e.at - last < DET5_WINDOW_MS) return null;
    this.alerted.set('*', e.at);
    const top = this.topRoute(e.at);
    const cls = mostFrequent(top.hits.map((h) => h.errorClass));
    return {
      detector: 'DET-5',
      errorClass: cls,
      message: `API 5xx 급증: ${top.key} ${top.hits.length}건(5분 창 전체 ${total}건)`,
      method: top.key.split(' ')[0],
      route: top.key.split(' ').slice(1).join(' '),
      source: 'api',
      requestId: top.hits[top.hits.length - 1]?.requestId,
      fingerprint: computeRouteFingerprint(
        top.key.split(' ')[0]!,
        top.key.split(' ').slice(1).join(' '),
        cls,
      ),
      occurredAt: e.at,
      detail: { windowTotal: total, routeCount: top.hits.length },
    };
  }

  private totalIn(now: number): number {
    let n = 0;
    for (const [k, list] of this.hits) {
      const kept = list.filter((h) => now - h.at < DET5_WINDOW_MS);
      if (kept.length === 0) this.hits.delete(k);
      else this.hits.set(k, kept);
      n += kept.length;
    }
    return n;
  }

  private topRoute(now: number): { key: string; hits: Hit5[] } {
    let best: { key: string; hits: Hit5[] } = { key: '', hits: [] };
    for (const [k, list] of this.hits) {
      const kept = list.filter((h) => now - h.at < DET5_WINDOW_MS);
      if (kept.length > best.hits.length) best = { key: k, hits: kept };
    }
    return best;
  }
}

function mostFrequent(xs: string[]): string {
  const m = new Map<string, number>();
  for (const x of xs) m.set(x, (m.get(x) ?? 0) + 1);
  let best = 'InternalError';
  let n = 0;
  for (const [k, v] of m) {
    if (v > n) {
      best = k;
      n = v;
    }
  }
  return best;
}

// ---- DET-4: 상태 점검 실패 ----

export const DET4_CONSECUTIVE = 3;

/** 60초마다 `/healthz`와 같은 검사를 하여 연속 3회 실패하면 한 번 알린다(연속이 끊기면 다시 센다). */
export class HealthFailureTracker {
  private streak = 0;
  private alerted = false;

  record(ok: boolean, at: number, reason?: string): Detection | null {
    if (ok) {
      this.streak = 0;
      this.alerted = false;
      return null;
    }
    this.streak += 1;
    if (this.streak < DET4_CONSECUTIVE || this.alerted) return null;
    this.alerted = true;
    return {
      detector: 'DET-4',
      errorClass: 'HealthCheckFailed',
      message: `상태 점검이 연속 ${this.streak}회 실패했습니다${reason ? `: ${reason}` : ''}`,
      source: 'periodic',
      occurredAt: at,
      detail: { consecutive: this.streak },
    };
  }
}

// ---- DET-2·3: 크래시·재시작 반복 ----

export const DET3_WINDOW_MS = 10 * 60_000;
export const DET3_THRESHOLD = 3;

export interface BootFacts {
  at: number;
  /** 직전 `bootId`가 정상 종료 표시 없이 끝남(watchdog 강제 재시작 포함) */
  previousCrashed: boolean;
  /** 호스트 부팅 ID가 바뀜 */
  hostRebooted: boolean;
  /** 최근 비정상 재시작 시각들(이번 포함, 오래된 것부터) */
  recentAbnormalRestarts: number[];
}

/** 기동 때 DET-2(크래시)와 DET-3(10분에 3회 이상 비정상 재시작)을 판정한다. 호스트 재부팅은 제외. */
export function detectOnBoot(f: BootFacts): Detection[] {
  if (!f.previousCrashed || f.hostRebooted) return [];
  const out: Detection[] = [];
  const within = f.recentAbnormalRestarts.filter((t) => f.at - t < DET3_WINDOW_MS).length;
  if (within >= DET3_THRESHOLD) {
    out.push({
      detector: 'DET-3',
      errorClass: 'RestartLoop',
      message: `10분 안에 비정상 재시작 ${within}회`,
      source: 'boot',
      occurredAt: f.at,
      detail: { restarts: within },
    });
  }
  out.push({
    detector: 'DET-2',
    errorClass: 'ServerCrash',
    message: '직전 실행이 정상 종료 표시 없이 끝났습니다.',
    source: 'boot',
    occurredAt: f.at,
  });
  return out;
}

// ---- DET-6: 화면 예외 ----

export const DET6_WINDOW_MS = 10 * 60_000;
export const DET6_THRESHOLD = 3;

/** 같은 LOG-8 지문이 10분에 3건 이상이면 한 번 알린다. */
export class ClientErrorTracker {
  private readonly hits = new Map<string, number[]>();
  private readonly alerted = new Map<string, number>();

  record(fp: string, e: { at: number; errorClass: string; message: string }): Detection | null {
    const list = (this.hits.get(fp) ?? []).filter((t) => e.at - t < DET6_WINDOW_MS);
    list.push(e.at);
    this.hits.set(fp, list);
    if (list.length < DET6_THRESHOLD) return null;
    const last = this.alerted.get(fp);
    if (last !== undefined && e.at - last < DET6_WINDOW_MS) return null;
    this.alerted.set(fp, e.at);
    return {
      detector: 'DET-6',
      errorClass: e.errorClass,
      message: e.message,
      module: 'client',
      source: 'api',
      occurredAt: e.at,
      detail: { clientFingerprint: fp, count: list.length },
    };
  }
}
