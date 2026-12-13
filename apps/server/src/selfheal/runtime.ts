import fs from 'node:fs';
import { getServerState, setServerState, type RepoDeps } from '../db/repos/index.js';
import {
  ClientErrorTracker,
  HealthFailureTracker,
  Http5xxTracker,
  classifyError,
  detectOnBoot,
  type Http5xxEvent,
} from './detector.js';
import { computeFingerprint } from './fingerprint.js';
import type { SelfHealService } from './ticket-factory.js';
import type { Detection } from './types.js';

// 21 3절: 감지기를 묶는 런타임. 서버 코드의 예외·5xx·상태 점검·화면 예외·기동 사실을 `SelfHealService`에 넘긴다.

const BOOT_KEY = 'selfheal.boot';
const SWEEP_MS = 60_000;
const HEALTH_MS = 60_000;

interface BootRecord {
  bootId: string;
  hostBootId: string | null;
  clean: boolean;
  abnormalRestarts: number[];
}

export interface RuntimeDeps {
  repo: RepoDeps;
  service: SelfHealService;
  bootId: string;
  /** `/healthz`와 같은 검사 */
  health: () => { ok: boolean; reason?: string | undefined };
  /** 호스트 부팅 ID(`/proc/sys/kernel/random/boot_id`). 시험에서 바꿀 수 있다. */
  hostBootId?: () => string | null;
}

function readHostBootId(): string | null {
  try {
    return fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
  } catch {
    return null;
  }
}

export class SelfHealRuntime {
  private readonly http5xx = new Http5xxTracker();
  private readonly healthFail = new HealthFailureTracker();
  private readonly clientErrors = new ClientErrorTracker();
  private timers: NodeJS.Timeout[] = [];

  constructor(private readonly d: RuntimeDeps) {}

  // ---- 기동·종료 ----

  /** 기동 때 직전 실행이 정상 종료했는지 보고 DET-2·3을 판정한다. 이번 실행을 "비정상 종료 가능" 상태로 표시한다. */
  onBoot(): Detection[] {
    const now = this.d.repo.clock.now();
    const host = (this.d.hostBootId ?? readHostBootId)();
    const prev = getServerState<BootRecord>(this.d.repo, BOOT_KEY)?.value;
    const crashed = prev !== undefined && prev !== null && !prev.clean;
    const hostRebooted = prev
      ? prev.hostBootId !== null && host !== null && prev.hostBootId !== host
      : false;
    const abnormal = [...(prev?.abnormalRestarts ?? [])];
    if (crashed && !hostRebooted) abnormal.push(now);
    const dets = detectOnBoot({
      at: now,
      previousCrashed: crashed,
      hostRebooted,
      recentAbnormalRestarts: abnormal,
    });
    setServerState(this.d.repo, BOOT_KEY, {
      bootId: this.d.bootId,
      hostBootId: host,
      clean: false,
      abnormalRestarts: abnormal.filter((t) => now - t < 3_600_000),
    } satisfies BootRecord);
    for (const det of dets) this.d.service.report(det);
    return dets;
  }

  /** 정상 종료 표시 */
  markCleanShutdown(): void {
    const prev = getServerState<BootRecord>(this.d.repo, BOOT_KEY)?.value;
    if (!prev) return;
    setServerState(this.d.repo, BOOT_KEY, { ...prev, clean: true });
  }

  // ---- 감지 입력 ----

  /** DET-1: API 처리기·작업 처리기·주기 작업의 내부 예외 */
  onException(
    err: unknown,
    ctx: {
      source: 'api' | 'job' | 'periodic';
      route?: string | undefined;
      method?: string | undefined;
      requestId?: string | undefined;
      jobId?: string | undefined;
      jobFailed?: boolean | undefined;
      periodicRecovered?: boolean | undefined;
      logLines?: string[] | undefined;
    },
  ): void {
    const e = err instanceof Error ? err : new Error(String(err));
    if (classifyError(err) === 'rejection') return;
    this.d.service.report(
      {
        detector: 'DET-1',
        errorClass: e.name === 'Error' ? 'InternalError' : e.name,
        message: e.message,
        stack: e.stack,
        ...ctx,
      },
      err,
    );
  }

  /** DET-5: 응답이 끝날 때마다 부른다. */
  onResponse(e: Http5xxEvent): void {
    const det = this.http5xx.record(e);
    if (det) this.d.service.report(det);
  }

  /** DET-6: 화면 예외(LOG-8의 지문) */
  onClientError(e: {
    message: string;
    stack?: string | undefined;
    route?: string | undefined;
  }): void {
    const at = this.d.repo.clock.now();
    const fp = computeFingerprint({
      detector: 'DET-6',
      errorClass: 'ClientError',
      message: e.message,
      stack: e.stack,
    });
    const det = this.clientErrors.record(fp, { at, errorClass: 'ClientError', message: e.message });
    if (det) {
      this.d.service.report({ ...det, stack: e.stack, route: e.route, fingerprint: fp });
    }
  }

  /** DET-4: 60초마다 호출 */
  checkHealth(): void {
    const r = this.d.health();
    const det = this.healthFail.record(r.ok, this.d.repo.clock.now(), r.reason);
    if (det) this.d.service.report(det);
  }

  sweep(): void {
    this.d.service.sweepRealerts();
    this.d.service.sweepRunLimits();
  }

  // ---- 주기 ----

  start(): void {
    if (this.timers.length > 0) return;
    const wrap = (fn: () => void) => () => {
      try {
        fn();
      } catch {
        /* 감지기가 새 장애를 만들지 않는다 */
      }
    };
    this.timers.push(
      setInterval(
        wrap(() => this.checkHealth()),
        HEALTH_MS,
      ).unref(),
    );
    this.timers.push(
      setInterval(
        wrap(() => this.sweep()),
        SWEEP_MS,
      ).unref(),
    );
  }

  stop(): void {
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    this.markCleanShutdown();
  }
}
