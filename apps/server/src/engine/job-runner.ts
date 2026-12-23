import type { Clock } from '../adapters/host/clock.js';
import {
  finishJob,
  finishRun,
  getJob,
  interruptJobForServer,
  listRunningRunsOfJob,
  markJobPausedForResource,
  markJobWaiting,
  requeueJobForRetry,
  resetInterruptCount,
  recordRunProcess,
  type JobRow,
  type RepoDeps,
  type ResourcePauseInput,
} from '../db/repos/index.js';
import { ENV_ERROR_LIMIT } from './env-errors.js';
import type { ModuleLogger } from '../logging/index.js';

// 08 2.3·2.4절·3.4절: 작업 실행 틀. 스케줄러가 배정한 작업을 종류별 실행기(`JobExecutor`)에 넘기고,
// 그 결과를 `jobs` 행에 반영한다. 실제 `claude` 호출·판정(Step 16~17)·Git(Step 18~)은 실행기가 맡는다.
// 티켓 상태 전이는 이 계층이 workflows를 import할 수 없으므로 `RunnerHooks`로 바깥(main.ts)이 이어 준다.

export type KillSignal = 'SIGTERM' | 'SIGKILL';
export const KILL_GRACE_MS = 20_000;

/** 실행기가 띄운 프로세스 그룹. 서버 종료·중지·취소 때 이 핸들로 신호를 보낸다. */
export interface ActiveProcess {
  pid: number;
  pgid: number;
  startTicks?: number | null;
  /** `runs` 행에 PID를 기록해 둘 때(기동 복구가 읽는다) */
  runId?: string | null;
  kill(signal: KillSignal): void;
}

export type AbortKind = 'stop' | 'cancel' | 'server' | 'resource';

export type JobResult =
  | { status: 'succeeded' }
  /** `retriesLeft`면 같은 작업을 다시 큐에(retry_count+1), 아니면 `failed` */
  | { status: 'failed'; retriesLeft: boolean; summary?: string }
  | {
      status: 'waiting';
      reason: Exclude<JobRow['waitReason'], null>;
      notBeforeAt?: number | null;
    }
  | {
      status: 'interrupted';
      reason: 'stop' | 'cancel' | 'server' | 'environment' | 'resource';
      /** `environment`일 때 원인 1줄(`ai_blocked.reason`·코멘트) */
      detail?: string;
    }
  | { status: 'canceled' };

export interface JobContext {
  job: JobRow;
  /** 중지·취소·서버 종료 때 abort된다. `abortKind()`가 이유를 알려 준다. */
  signal: AbortSignal;
  abortKind(): AbortKind | null;
  /** 시험 포트 번호(0~15). 19 9절 */
  portSlot: number | null;
  registerProcess(p: ActiveProcess): void;
  unregisterProcess(p: ActiveProcess): void;
  /** 빌드 슬롯을 잡는다(빈 슬롯이 생길 때까지 기다림). 돌려 받은 함수로 반납한다. */
  acquireBuildSlot(): Promise<() => void>;
}

export interface JobExecutor {
  execute(ctx: JobContext): Promise<JobResult>;
}

export type ExecutorMap = Partial<Record<JobRow['kind'], JobExecutor>>;

export interface RunnerHooks {
  /** 서버 중단으로 작업이 `queued`(또는 3회 연속이면 `waiting`)로 바뀐 직후. 티켓 전이(T-C-07)를 잇는다. */
  onServerInterrupted?(job: JobRow, info: { consecutive: number; stopped: boolean }): void;
  /**
   * 실행 환경 오류(08 7.4절)로 작업이 `queued`(3회 연속이면 `waiting`)로 바뀐 직후.
   * `ai_blocked`를 켜고 티켓 전이·코멘트를 잇는다.
   */
  onEnvironmentInterrupted?(
    job: JobRow,
    info: { consecutive: number; stopped: boolean; reason: string },
  ): void;
  /** 자원 일시정지(19 7.2절)를 `jobs`에 기록한 직후. 티켓 `waitingFor=resource`(T-C-11)와 시스템 코멘트를 잇는다. */
  onResourcePaused?(job: JobRow, info: ResourcePauseInput): void;
  /** 작업 결과를 `jobs`에 반영한 직후(서버 중단 제외). 티켓 전이·다음 작업 등록(08 2.4절)을 잇는다. */
  onJobEnded?(job: JobRow, result: JobResult): void;
  /** 배정 가능 여부가 바뀔 수 있는 사건(작업 종료 등) */
  onSettled?(jobId: string): void;
}

export interface JobRunnerOptions {
  repo: RepoDeps;
  clock: Clock;
  log: ModuleLogger;
  executors?: ExecutorMap;
  hooks?: RunnerHooks;
  acquireBuildSlot?: (ownerId: string) => Promise<() => void>;
  graceMs?: number;
}

interface Active {
  job: JobRow;
  controller: AbortController;
  abortKind: AbortKind | null;
  procs: Set<ActiveProcess>;
  settled: Promise<void>;
  /** 서버 종료 기록(recordInterrupted)이 이미 처리했다 */
  recorded: boolean;
  killTimer: { cancel(): void } | null;
}

export class JobRunner {
  private readonly repo: RepoDeps;
  private readonly clock: Clock;
  private readonly log: ModuleLogger;
  private readonly executors: ExecutorMap;
  private readonly hooks: RunnerHooks;
  private readonly acquire: (ownerId: string) => Promise<() => void>;
  private readonly graceMs: number;
  private readonly active = new Map<string, Active>();
  /** `pauseForResource`가 정한 일시정지 정보. 실행기가 돌아오면 `applyResult`가 꺼내 쓴다 */
  private readonly pendingPause = new Map<string, ResourcePauseInput>();
  private idleWaiters: (() => void)[] = [];

  constructor(o: JobRunnerOptions) {
    this.repo = o.repo;
    this.clock = o.clock;
    this.log = o.log;
    this.executors = { ...o.executors };
    this.hooks = o.hooks ?? {};
    this.acquire = o.acquireBuildSlot ?? (async () => () => {});
    this.graceMs = o.graceMs ?? KILL_GRACE_MS;
  }

  register(kind: JobRow['kind'], executor: JobExecutor): void {
    this.executors[kind] = executor;
  }

  /** 이 종류를 실행할 수 있는가(없으면 스케줄러가 배정하지 않는다). */
  canRun(kind: JobRow['kind']): boolean {
    return this.executors[kind] !== undefined;
  }

  /** 등록된 실행기 종류(기동 로그용) */
  kinds(): JobRow['kind'][] {
    return Object.keys(this.executors) as JobRow['kind'][];
  }

  get activeCount(): number {
    return this.active.size;
  }

  isActive(jobId: string): boolean {
    return this.active.has(jobId);
  }

  /** 배정된(이미 `running`으로 바뀐) 작업의 실행을 시작한다. */
  start(job: JobRow): Promise<void> {
    const executor = this.executors[job.kind];
    const existing = this.active.get(job.id);
    if (existing) return existing.settled;
    if (!executor) return Promise.resolve();
    const controller = new AbortController();
    const entry: Active = {
      job,
      controller,
      abortKind: null,
      procs: new Set(),
      settled: Promise.resolve(),
      recorded: false,
      killTimer: null,
    };
    const ctx: JobContext = {
      job,
      signal: controller.signal,
      abortKind: () => entry.abortKind,
      portSlot: job.portSlot,
      registerProcess: (p) => {
        entry.procs.add(p);
        if (p.runId) {
          recordRunProcess(this.repo, p.runId, {
            pid: p.pid,
            pgid: p.pgid,
            procStartTicks: p.startTicks ?? null,
          });
        }
        // 이미 중단이 요청된 뒤에 뜬 프로세스는 바로 종료한다.
        if (entry.abortKind) this.killOne(p, 'SIGTERM');
      },
      unregisterProcess: (p) => {
        entry.procs.delete(p);
      },
      acquireBuildSlot: () => this.acquire(job.id),
    };
    this.active.set(job.id, entry);
    entry.settled = (async () => {
      let result: JobResult;
      try {
        result = await executor.execute(ctx);
      } catch (err) {
        this.log.error('job.executor_failed', '작업 실행기가 예외를 던졌습니다.', {
          err,
          jobId: job.id,
          kind: job.kind,
        });
        result = { status: 'failed', retriesLeft: false, summary: '실행기 오류' };
      }
      this.settle(entry, result);
    })();
    return entry.settled;
  }

  private settle(entry: Active, result: JobResult): void {
    entry.killTimer?.cancel();
    if (!entry.recorded) {
      try {
        this.applyResult(entry.job.id, result);
      } catch (err) {
        this.log.error('job.apply_failed', '작업 결과를 기록하지 못했습니다.', {
          err,
          jobId: entry.job.id,
        });
      }
    }
    this.active.delete(entry.job.id);
    try {
      this.hooks.onSettled?.(entry.job.id);
    } catch (err) {
      this.log.error('job.hook_failed', '작업 종료 후처리 오류', { err, jobId: entry.job.id });
    }
    if (this.active.size === 0) {
      const w = this.idleWaiters;
      this.idleWaiters = [];
      for (const f of w) f();
    }
  }

  /** 08 2.4절 중 `jobs` 쪽 반영. 작업이 이미 `running`이 아니면(다른 트랜잭션이 처리) 아무것도 하지 않는다. */
  applyResult(jobId: string, result: JobResult): void {
    const cur = getJob(this.repo, jobId);
    if (cur?.state !== 'running') return;
    if (result.status === 'interrupted' && result.reason === 'server') {
      this.pendingPause.delete(jobId);
      this.interruptForServer(cur);
      return;
    }
    if (result.status === 'interrupted' && result.reason === 'environment') {
      this.pendingPause.delete(jobId);
      this.interruptForEnvironment(cur, result.detail ?? 'AI 실행 환경 오류');
      return;
    }
    const pause = this.pendingPause.get(jobId);
    this.pendingPause.delete(jobId);
    if (pause && result.status === 'interrupted' && result.reason === 'resource') {
      this.pauseForResourceRecorded(cur, pause);
      return;
    }
    // 정상 종료 외의 결과도 "interrupted 외"이므로 연속 중단 횟수를 되돌린다.
    if (result.status !== 'interrupted') resetInterruptCount(this.repo, jobId);
    switch (result.status) {
      case 'succeeded':
        finishJob(this.repo, jobId, 'succeeded');
        break;
      case 'failed':
        if (result.retriesLeft) requeueJobForRetry(this.repo, jobId);
        else finishJob(this.repo, jobId, 'failed');
        break;
      case 'waiting':
        markJobWaiting(this.repo, jobId, result.reason, {
          notBeforeAt: result.notBeforeAt ?? null,
        });
        break;
      case 'canceled':
        finishJob(this.repo, jobId, 'canceled');
        break;
      case 'interrupted':
        if (result.reason === 'cancel') finishJob(this.repo, jobId, 'canceled');
        else {
          // stop, 그리고 자원 일시정지 정보 없이 남은 경우 모두 사람 조치 대기
          if (result.reason === 'resource') {
            this.log.warn(
              'job.resource_unhandled',
              '자원 일시정지 기록 없이 중단되어 조치 대기로 둡니다.',
              {
                jobId,
              },
            );
          }
          markJobWaiting(this.repo, jobId, 'action');
        }
        break;
    }
    const after = getJob(this.repo, jobId);
    if (after) {
      try {
        this.hooks.onJobEnded?.(after, result);
      } catch (err) {
        this.log.error('job.hook_failed', '작업 종료 후처리 오류', { err, jobId });
      }
    }
  }

  /**
   * 19 7.2절: 자원 일시정지 기록. run은 `interrupted`(사유 `resource`), 작업은 `waiting`(`resource`)이다.
   * `retry_count`·`interrupt_count`·`limit_wait_count`는 바꾸지 않는다(연속 중단 횟수도 되돌리지 않는다).
   */
  private pauseForResourceRecorded(job: JobRow, info: ResourcePauseInput): void {
    for (const run of listRunningRunsOfJob(this.repo, job.id)) {
      finishRun(this.repo, run.id, { status: 'interrupted', interruptReason: 'resource' });
    }
    if (!markJobPausedForResource(this.repo, job.id, info)) return;
    const after = getJob(this.repo, job.id);
    if (!after) return;
    try {
      this.hooks.onResourcePaused?.(after, info);
    } catch (err) {
      this.log.error('job.hook_failed', '자원 일시정지 후처리 오류', { err, jobId: job.id });
    }
  }

  /**
   * 자원 일시정지를 요청한다: 정보를 기록해 두고 프로세스 그룹에 SIGTERM(20초 뒤 SIGKILL, 08 4.5절)을 보낸다.
   * 실행 중이 아니면 false. 실행기는 `abortKind()==='resource'`일 때 `{ status:'interrupted', reason:'resource' }`를 돌려줘야 한다.
   */
  pauseForResource(jobId: string, info: ResourcePauseInput): boolean {
    const entry = this.active.get(jobId);
    if (!entry || entry.abortKind) return false;
    this.pendingPause.set(jobId, info);
    this.abort(entry, 'resource');
    return true;
  }

  /** 서버 중단: 남은 run을 `interrupted`로, 작업을 `queued`·`queue_rank=0`으로(3회 연속이면 `waiting`). */
  private interruptForServer(job: JobRow): void {
    for (const run of listRunningRunsOfJob(this.repo, job.id)) {
      finishRun(this.repo, run.id, { status: 'interrupted', interruptReason: 'server' });
    }
    const res = interruptJobForServer(this.repo, job.id);
    if (!res) return;
    try {
      this.hooks.onServerInterrupted?.(res.job, {
        consecutive: res.consecutive,
        stopped: res.stopped,
      });
    } catch (err) {
      this.log.error('job.hook_failed', '서버 중단 후처리 오류', { err, jobId: job.id });
    }
  }

  /**
   * 08 7.4절: 실행 환경 오류는 티켓의 실패가 아니다. 재시도 횟수를 쓰지 않고 `queued`·`queue_rank=0`으로 되돌린다.
   * 같은 작업에서 연속 3회면 `waiting`(`action`). 연속 횟수는 서버 중단과 같은 `interrupt_count`로 센다.
   */
  private interruptForEnvironment(job: JobRow, reason: string): void {
    for (const run of listRunningRunsOfJob(this.repo, job.id)) {
      finishRun(this.repo, run.id, { status: 'interrupted', interruptReason: 'environment' });
    }
    const res = interruptJobForServer(this.repo, job.id, ENV_ERROR_LIMIT);
    if (!res) return;
    try {
      this.hooks.onEnvironmentInterrupted?.(res.job, {
        consecutive: res.consecutive,
        stopped: res.stopped,
        reason,
      });
    } catch (err) {
      this.log.error('job.hook_failed', '환경 오류 후처리 오류', { err, jobId: job.id });
    }
  }

  // ---- 중지·취소·종료 ----

  /**
   * 실행 중 작업을 중단시킨다. 프로세스 그룹에 SIGTERM, 유예 뒤 SIGKILL. 이유는 `kind`를 주지 않으면 DB로
   * 판단한다(이미 `canceled`면 취소, 아니면 중지).
   */
  stop(jobId: string, kind?: AbortKind): boolean {
    const entry = this.active.get(jobId);
    if (!entry) return false;
    const k = kind ?? (getJob(this.repo, jobId)?.state === 'canceled' ? 'cancel' : 'stop');
    // 자원 일시정지 도중 사람의 중지·취소가 오면 그쪽이 이긴다(자동 재개하지 않는다).
    if (entry.abortKind === 'resource' && k !== 'server') {
      entry.abortKind = k;
      this.pendingPause.delete(jobId);
    }
    this.abort(entry, k);
    return true;
  }

  private abort(entry: Active, kind: AbortKind): void {
    entry.abortKind ??= kind;
    if (!entry.controller.signal.aborted) entry.controller.abort(kind);
    for (const p of [...entry.procs]) this.killOne(p, 'SIGTERM');
    entry.killTimer ??= this.clock.setTimer(() => {
      for (const p of [...entry.procs]) this.killOne(p, 'SIGKILL');
    }, this.graceMs);
  }

  private killOne(p: ActiveProcess, signal: KillSignal): void {
    try {
      p.kill(signal);
    } catch (err) {
      this.log.warn('job.kill_failed', '프로세스 그룹에 신호를 보내지 못했습니다.', {
        err,
        pgid: p.pgid,
        signal,
      });
    }
  }

  /** 실행 중인 모든 프로세스 그룹에 신호를 보낸다. SIGTERM이면 실행기에도 중단(서버 종료)을 알린다. */
  signalAll(signal: KillSignal): void {
    for (const entry of this.active.values()) {
      if (signal === 'SIGTERM') {
        entry.abortKind ??= 'server';
        if (!entry.controller.signal.aborted) entry.controller.abort(entry.abortKind);
      }
      for (const p of [...entry.procs]) this.killOne(p, signal);
    }
  }

  whenIdle(): Promise<void> {
    if (this.active.size === 0) return Promise.resolve();
    return new Promise((resolve) => this.idleWaiters.push(resolve));
  }

  /** 종료 마지막 단계: 아직 끝나지 않은 작업을 "서버 중단"으로 기록하고 재개 대상으로 저장한다(02 8.3절 ④). */
  async recordInterrupted(): Promise<void> {
    for (const entry of this.active.values()) {
      entry.recorded = true;
      try {
        this.interruptForServer(getJob(this.repo, entry.job.id) ?? entry.job);
      } catch (err) {
        this.log.error('job.record_interrupt_failed', '중단 기록 실패', {
          err,
          jobId: entry.job.id,
        });
      }
    }
  }
}
