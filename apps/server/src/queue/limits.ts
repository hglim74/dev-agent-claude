import { getSetting, type JobRow, type RepoDeps } from '../db/repos/index.js';

// 08 3.2절·02 8.2절: 동시 실행 제한. 값은 전역 설정이고 서버가 바꾸지 않는다.
// 티켓당 running 1개·프로젝트당 머지 1개는 부분 유일 인덱스(`ux_jobs_running_*`)가 최종 방어선이다.

export const DEFAULT_MAX_CONCURRENT_RUNS = 2;
export const DEFAULT_MAX_CONCURRENT_BUILDS = 1;
export const PORT_SLOT_COUNT = 16;
/** 새 AI run은 자원 표본 1회(5초)에 최대 1개(19 6.2절) */
export const AI_START_INTERVAL_MS = 5_000;
/** 24시간 넘게 기다린 `medium`·`low`는 `high`로 본다(기아 방지) */
export const STARVATION_MS = 24 * 60 * 60 * 1000;

export interface ConcurrencyLimits {
  maxConcurrentRuns: number;
  maxConcurrentBuilds: number;
}

function clampInt(v: unknown, min: number, max: number, dflt: number): number {
  return typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max ? v : dflt;
}

/** 전역 설정에서 읽는다. 값이 없거나 범위를 벗어나면 기본값(1~8, 1~4). */
export function readConcurrencyLimits(repo: RepoDeps): ConcurrencyLimits {
  return {
    maxConcurrentRuns: clampInt(
      getSetting(repo, { scope: 'global' }, 'maxConcurrentRuns'),
      1,
      8,
      DEFAULT_MAX_CONCURRENT_RUNS,
    ),
    maxConcurrentBuilds: clampInt(
      getSetting(repo, { scope: 'global' }, 'maxConcurrentBuilds'),
      1,
      4,
      DEFAULT_MAX_CONCURRENT_BUILDS,
    ),
  };
}

/** 전역 `maxLimitWaits`(0~100, 기본 24). 0이면 한도에 처음 도달할 때 바로 조치 대기(ERR-LIM-3) */
export function readMaxLimitWaits(repo: RepoDeps): number {
  return clampInt(getSetting(repo, { scope: 'global' }, 'maxLimitWaits'), 0, 100, 24);
}

/** 머지 직렬화 대상 */
export const MERGE_KINDS: readonly JobRow['kind'][] = ['merge', 'merge_sub'];
/** 프로젝트 폴더를 직접 쓰므로 그 프로젝트에서 단독 실행하는 작업 */
export const EXCLUSIVE_KINDS: readonly JobRow['kind'][] = ['claude_init', 'import_claude_md'];
/** 상위 티켓의 작업. 하위 티켓의 작업과 겹치지 않는다(08 3.3절 3번) */
export const PARENT_SCOPE_KINDS: readonly JobRow['kind'][] = [
  'spec_plan',
  'spec_doc',
  'spec_cross_check',
  'spec_optimize',
  'impl_plan',
  'guide',
  'merge',
];

export function isMergeKind(kind: JobRow['kind']): boolean {
  return MERGE_KINDS.includes(kind);
}

/** 사용 중이 아닌 가장 작은 시험 포트 번호(0~15). 없으면 null */
export function pickPortSlot(used: Iterable<number | null>): number | null {
  const taken = new Set<number>();
  for (const u of used) if (u !== null) taken.add(u);
  for (let i = 0; i < PORT_SLOT_COUNT; i++) if (!taken.has(i)) return i;
  return null;
}

/**
 * 빌드 슬롯(서버 메모리 세마포어). 슬롯을 쥔 쪽은 AI 슬롯을 기다리지 않으므로 교착이 없다(08 3.2절).
 * 재시작하면 모두 빈다.
 */
export class BuildSlots {
  private readonly holders = new Set<string>();
  private readonly waiters: { owner: string; resolve: () => void }[] = [];

  constructor(private readonly capacity: () => number) {}

  get used(): number {
    return this.holders.size;
  }

  get waiting(): number {
    return this.waiters.length;
  }

  has(owner: string): boolean {
    return this.holders.has(owner);
  }

  get available(): boolean {
    return this.holders.size < this.capacity() && this.waiters.length === 0;
  }

  /** 즉시 잡을 수 있으면 잡는다(같은 소유자가 이미 쥐고 있으면 true) */
  tryAcquire(owner: string): boolean {
    if (this.holders.has(owner)) return true;
    if (this.holders.size >= this.capacity() || this.waiters.length > 0) return false;
    this.holders.add(owner);
    return true;
  }

  /** 슬롯이 날 때까지 기다린 뒤 잡고, 반납 함수를 돌려 준다. */
  async acquire(owner: string): Promise<() => void> {
    if (!this.tryAcquire(owner)) {
      await new Promise<void>((resolve) => this.waiters.push({ owner, resolve }));
    }
    return () => this.release(owner);
  }

  release(owner: string): void {
    if (!this.holders.delete(owner)) return;
    this.grant();
  }

  /** 상한이 늘었을 때 대기자를 깨운다. */
  grant(): void {
    while (this.waiters.length > 0 && this.holders.size < this.capacity()) {
      const w = this.waiters.shift();
      if (!w) break;
      this.holders.add(w.owner);
      w.resolve();
    }
  }
}
