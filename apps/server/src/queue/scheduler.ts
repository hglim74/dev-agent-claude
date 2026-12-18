import type { Clock, TimerHandle } from '../adapters/host/clock.js';
import {
  getOpenLimitEvent,
  getProject,
  getServerState,
  getSetting,
  getTicket,
  isProjectCleanupLocked,
  listDependencies,
  listJobsByState,
  listQueuedJobs,
  listRunningJobs,
  markJobRunning,
  type JobRow,
  type ProjectRow,
  type RepoDeps,
  type TicketRow,
} from '../db/repos/index.js';
import type { ListeningPorts } from '../adapters/host/listening-ports.js';
import type { JobRunner } from '../engine/job-runner.js';
import type { ModuleLogger } from '../logging/index.js';
import { sortCandidates, type DispatchCandidate, type Priority } from './dispatch-order.js';
import {
  AI_START_INTERVAL_MS,
  EXCLUSIVE_KINDS,
  PARENT_SCOPE_KINDS,
  isMergeKind,
  type BuildSlots,
  type ConcurrencyLimits,
} from './limits.js';
import { orderGroup } from './dispatch-order.js';
import { pickTestPortSlot } from './test-ports.js';
import { isConfigBlock } from './block-reason.js';

// 08 3.3절·19 6.3절: 배정. 작업 등록·종료·재개 직후(`trigger`)와 5초 주기(`start`)로 시도한다.
// 조건에 막힌 후보는 건너뛰고 다음 후보를 본다. 막힌 이유(`BlockReason`)는 조회 때 계산한다(`explain`).

export const DISPATCH_INTERVAL_MS = 5_000;

export type BlockReason =
  | 'no_executor'
  | 'project'
  | 'dispatch_paused'
  | 'disk_blocked'
  | 'ai_blocked'
  | 'ticket_running'
  | 'family_running'
  | 'merge_running'
  | 'project_exclusive'
  | 'exclusive_tests'
  | 'incident_running'
  | 'dependency'
  | 'subtask_start'
  | 'file_overlap'
  | 'external_script'
  | 'cleanup'
  | 'limit'
  | 'ai_slot'
  | 'ai_rate'
  | 'build_slot'
  | 'slot'
  | 'resources'
  | 'resource_paused';

/** 다른 단계(자원 감시·부모-하위 착수 조건·외부 스크립트 락)가 채우는 배정 조건. 없으면 통과로 본다. */
export interface SchedulerHooks {
  /** 3.5절: 프로젝트 폴더의 스크립트 락을 외부 프로세스가 잡고 있는가 */
  externalScriptBusy?(project: ProjectRow): boolean;
  /** 19 3.2절: 하위 티켓의 첫 작업 착수 조건(상위 상태·`changeFiles` 겹침·`maxSteps` 여유) */
  subtaskMayStart?(job: JobRow, ticket: TicketRow): boolean;
  /** 19 3.2절: `subtaskMayStart`의 이유 있는 형태. 있으면 이것을 먼저 본다(`dependency`·`file_overlap`·`subtask_start`) */
  subtaskStartBlock?(
    job: JobRow,
    ticket: TicketRow,
  ): 'dependency' | 'file_overlap' | 'subtask_start' | null;
  /** 19 6.1절: 메모리·부하·디스크 배정 조건(머지는 디스크만) */
  resourcesAllow?(job: JobRow): boolean;
  /** 작업이 `running`으로 바뀌고 실행기에 넘어간 직후 */
  onStarted?(job: JobRow): void;
  /** 실행기가 돌아온 직후(성공·실패·대기·중단 모두). 스크립트 락 참조 횟수 반납에 쓴다(3.5절). */
  onFinished?(job: JobRow): void;
  /** 작업이 처음 `external_script`로 막혔을 때 1회(락 대기 코멘트용, 3.5절) */
  onExternalScriptBlocked?(job: JobRow): void;
}

export interface SchedulerOptions {
  repo: RepoDeps;
  clock: Clock;
  log: ModuleLogger;
  runner: JobRunner;
  buildSlots: BuildSlots;
  limits: () => ConcurrencyLimits;
  hooks?: SchedulerHooks;
  /** 19 9절: 지금 LISTEN 중인 포트. 범위 안에 열린 포트가 있는 번호는 건너뛴다 */
  listeningPorts?: ListeningPorts;
  intervalMs?: number;
}

export interface DispatchResult {
  started: JobRow[];
  blocked: Map<string, BlockReason>;
}

function flagOn(value: unknown): boolean {
  if (value === true) return true;
  if (typeof value === 'object' && value !== null) {
    const v = value as Record<string, unknown>;
    return v.on === true || v.paused === true || v.blocked === true || v.value === true;
  }
  return false;
}

interface Snapshot {
  now: number;
  running: JobRow[];
  tickets: Map<string, TicketRow | undefined>;
  projects: Map<string, ProjectRow | undefined>;
  dispatchPaused: boolean;
  diskBlocked: boolean;
  aiBlocked: boolean;
  limitOpen: boolean;
  resourcePausedPending: boolean;
  limits: ConcurrencyLimits;
  listening: ReadonlySet<number>;
}

export class Scheduler {
  private readonly repo: RepoDeps;
  private readonly clock: Clock;
  private readonly log: ModuleLogger;
  private readonly runner: JobRunner;
  private readonly buildSlots: BuildSlots;
  private readonly limits: () => ConcurrencyLimits;
  private readonly hooks: SchedulerHooks;
  private readonly listeningPorts: ListeningPorts | undefined;
  private readonly intervalMs: number;
  private timer: TimerHandle | null = null;
  private assigning = false;
  private pendingTrigger = false;
  private lastAiStartAt = Number.NEGATIVE_INFINITY;
  private readonly externalNotified = new Set<string>();
  /** 작업별 직전 막힘 사유(바뀔 때만 로그) */
  private readonly lastBlock = new Map<string, BlockReason>();

  constructor(o: SchedulerOptions) {
    this.repo = o.repo;
    this.clock = o.clock;
    this.log = o.log;
    this.runner = o.runner;
    this.buildSlots = o.buildSlots;
    this.limits = o.limits;
    this.hooks = o.hooks ?? {};
    this.listeningPorts = o.listeningPorts;
    this.intervalMs = o.intervalMs ?? DISPATCH_INTERVAL_MS;
  }

  get isAssigning(): boolean {
    return this.assigning;
  }

  /** 배정을 시작한다(첫 시도 포함, 이후 `intervalMs`마다). */
  start(): void {
    if (this.assigning) return;
    this.assigning = true;
    this.tick();
  }

  /** 새 배정을 멈춘다. 실행 중 작업은 건드리지 않는다. */
  stop(): void {
    this.assigning = false;
    this.timer?.cancel();
    this.timer = null;
  }

  private tick = (): void => {
    if (!this.assigning) return;
    try {
      this.dispatchOnce();
    } catch (err) {
      this.log.error('queue.dispatch_failed', '작업 배정 중 오류가 났습니다.', { err });
    }
    this.timer = this.clock.setTimer(this.tick, this.intervalMs);
  };

  /** 작업 등록·종료·재개 직후 배정을 한 번 더 시도한다(여러 번 불러도 한 번으로 합친다). */
  trigger(): void {
    if (!this.assigning || this.pendingTrigger) return;
    this.pendingTrigger = true;
    queueMicrotask(() => {
      this.pendingTrigger = false;
      if (!this.assigning) return;
      try {
        this.dispatchOnce();
      } catch (err) {
        this.log.error('queue.dispatch_failed', '작업 배정 중 오류가 났습니다.', { err });
      }
    });
  }

  // ---- 판정 ----

  private snapshot(): Snapshot {
    const flag = (k: string): boolean => flagOn(getServerState(this.repo, k)?.value);
    const waitingResource = listJobsByState(this.repo, 'waiting').some(
      (j) => j.waitReason === 'resource',
    );
    return {
      now: this.clock.now(),
      running: listRunningJobs(this.repo),
      tickets: new Map(),
      projects: new Map(),
      dispatchPaused: flag('dispatch_paused'),
      diskBlocked: flag('disk_blocked'),
      aiBlocked: flag('ai_blocked'),
      limitOpen: getOpenLimitEvent(this.repo) !== undefined,
      resourcePausedPending: waitingResource,
      limits: this.limits(),
      listening: this.listeningPorts?.listening() ?? new Set<number>(),
    };
  }

  private ticketOf(s: Snapshot, id: string): TicketRow | undefined {
    if (!s.tickets.has(id)) s.tickets.set(id, getTicket(this.repo, id));
    return s.tickets.get(id);
  }

  private projectOf(s: Snapshot, id: string): ProjectRow | undefined {
    if (!s.projects.has(id)) s.projects.set(id, getProject(this.repo, id));
    return s.projects.get(id);
  }

  private rootOf(s: Snapshot, t: TicketRow): TicketRow {
    return (t.parentId ? this.ticketOf(s, t.parentId) : undefined) ?? t;
  }

  private isIncident(t: TicketRow): boolean {
    return t.type === 'issue' && t.origin === 'system';
  }

  private exclusiveTests(projectId: string): boolean {
    const v =
      getSetting<boolean>(this.repo, { scope: 'project', projectId }, 'exclusiveTests') ??
      getSetting<boolean>(this.repo, { scope: 'global' }, 'exclusiveTests');
    return v === true;
  }

  /** 08 3.3절 조건을 순서대로 본다. 막혔으면 이유, 아니면 null */
  private check(job: JobRow, s: Snapshot, group2Queued: boolean): BlockReason | null {
    if (!this.runner.canRun(job.kind)) return 'no_executor';
    const ticket = this.ticketOf(s, job.ticketId);
    const project = this.projectOf(s, job.projectId);
    if (!ticket || !project) return 'project';
    const projectOk =
      project.status === 'active' || (project.status === 'setup' && ticket.type === 'setup');
    if (!projectOk) return 'project';
    if (s.dispatchPaused) return 'dispatch_paused';
    if (s.diskBlocked) return 'disk_blocked';
    const isAi = job.resource === 'ai';
    if (s.aiBlocked && job.resource !== 'other') return 'ai_blocked';

    // 같은 티켓에 running 작업이 있으면 안 된다.
    if (s.running.some((r) => r.ticketId === job.ticketId)) return 'ticket_running';
    // 상위의 작업과 그 하위의 작업은 겹치지 않는다.
    for (const r of s.running) {
      const rt = this.ticketOf(s, r.ticketId);
      if (!rt) continue;
      if (ticket.parentId === rt.id && PARENT_SCOPE_KINDS.includes(r.kind)) return 'family_running';
      if (rt.parentId === ticket.id && PARENT_SCOPE_KINDS.includes(job.kind))
        return 'family_running';
      // 하위 티켓은 메인 worktree를 공유하므로 같은 상위의 형제 작업과 동시에 돌지 않는다(merge_sub 포함).
      if (ticket.type === 'subtask' && ticket.parentId && rt.parentId === ticket.parentId)
        return 'family_running';
    }
    // 프로젝트당 머지 1개
    if (
      isMergeKind(job.kind) &&
      s.running.some((r) => r.projectId === job.projectId && isMergeKind(r.kind))
    ) {
      return 'merge_running';
    }
    // 프로젝트 폴더를 직접 쓰는 작업은 그 프로젝트에서 단독
    const inProject = s.running.filter((r) => r.projectId === job.projectId);
    if (
      EXCLUSIVE_KINDS.includes(job.kind)
        ? inProject.length > 0
        : inProject.some((r) => EXCLUSIVE_KINDS.includes(r.kind))
    ) {
      return 'project_exclusive';
    }
    if (
      (isAi || job.resource === 'build') &&
      inProject.some((r) => r.resource === job.resource) &&
      this.exclusiveTests(job.projectId)
    ) {
      return 'exclusive_tests';
    }
    // 자가 장애 티켓은 동시에 진행 1건(하위 포함)
    const root = this.rootOf(s, ticket);
    if (this.isIncident(root)) {
      for (const r of s.running) {
        const rt = this.ticketOf(s, r.ticketId);
        const rr = rt ? this.rootOf(s, rt) : undefined;
        if (rr && this.isIncident(rr) && rr.id !== root.id) return 'incident_running';
      }
    }
    // dependsOn의 티켓이 모두 done
    if (listDependencies(this.repo, ticket.id).some((d) => d.status !== 'done'))
      return 'dependency';
    if (ticket.type === 'subtask') {
      const sb = this.hooks.subtaskStartBlock?.(job, ticket);
      if (sb) return sb;
      if (this.hooks.subtaskMayStart?.(job, ticket) === false) return 'subtask_start';
    }
    if (this.hooks.externalScriptBusy?.(project)) return 'external_script';
    if (isProjectCleanupLocked(this.repo, job.projectId)) return 'cleanup';

    if (isAi && s.limitOpen) return 'limit';
    if (isAi) {
      const ai = s.running.filter((r) => r.resource === 'ai').length;
      if (ai >= s.limits.maxConcurrentRuns) return 'ai_slot';
      if (s.now - this.lastAiStartAt < AI_START_INTERVAL_MS) return 'ai_rate';
    }
    if (job.resource === 'build' && !this.buildSlots.available) return 'build_slot';
    if (this.pickSlot(s) === null) return 'slot';

    if (this.hooks.resourcesAllow?.(job) === false) return 'resources';
    // 재개 가능한 자원 일시정지 작업이 있으면 새 ai·build는 배정하지 않는다(최소 1개 진행 보장은 예외, 19 8.3절).
    if (
      job.resource !== 'other' &&
      orderGroup(job) !== 2 &&
      (s.resourcePausedPending || group2Queued)
    ) {
      if (s.running.some((r) => r.resource !== 'other')) return 'resource_paused';
    }
    return null;
  }

  private pickSlot(s: Snapshot): number | null {
    return pickTestPortSlot(
      s.running.map((r) => r.portSlot),
      s.listening,
    );
  }

  private candidates(s: Snapshot): DispatchCandidate[] {
    const out: DispatchCandidate[] = [];
    for (const job of listQueuedJobs(this.repo)) {
      const t = this.ticketOf(s, job.ticketId);
      const parent = t?.parentId ? this.ticketOf(s, t.parentId) : undefined;
      out.push({
        job,
        priority: ((parent ?? t)?.priority ?? 'medium') as Priority,
        planOrder: t?.planOrder ?? null,
      });
    }
    return out;
  }

  /** 지금 배정할 수 있는 만큼 배정한다(동기). 새 AI run은 `AI_START_INTERVAL_MS`에 1개까지. */
  dispatchOnce(): DispatchResult {
    // 대기열이 비어 있는 5초 주기 대부분은 질의 1번으로 끝낸다.
    if (listQueuedJobs(this.repo).length === 0) return { started: [], blocked: new Map() };
    const s = this.snapshot();
    const sorted = sortCandidates(this.candidates(s), s.now);
    const group2Queued = sorted.some((c) => orderGroup(c.job) === 2);
    const started: JobRow[] = [];
    const blocked = new Map<string, BlockReason>();
    for (const c of sorted) {
      const reason = this.check(c.job, s, group2Queued);
      if (reason) {
        blocked.set(c.job.id, reason);
        this.noteBlock(c.job, reason);
        if (reason === 'external_script') this.noteExternalBlocked(c.job);
        continue;
      }
      this.externalNotified.delete(c.job.id);
      const job = this.begin(c.job, s);
      if (!job) {
        blocked.set(c.job.id, 'slot');
        this.noteBlock(c.job, 'slot');
        continue;
      }
      this.lastBlock.delete(c.job.id);
      started.push(job);
      s.running.push(job);
      if (job.resource === 'ai') this.lastAiStartAt = s.now;
    }
    // 대기열에서 빠진 작업(취소·완료 등)의 기억을 지운다.
    for (const id of this.lastBlock.keys()) {
      if (!sorted.some((c) => c.job.id === id)) this.lastBlock.delete(id);
    }
    return { started, blocked };
  }

  /** 사유가 바뀔 때만 `queue.job_blocked`를 남긴다(구성 문제는 warn, 나머지는 debug). */
  private noteBlock(job: JobRow, reason: BlockReason): void {
    if (this.lastBlock.get(job.id) === reason) return;
    this.lastBlock.set(job.id, reason);
    const fields = { jobId: job.id, kind: job.kind, ticketId: job.ticketId, reason };
    if (isConfigBlock(reason))
      this.log.warn('queue.job_blocked', '작업이 배정되지 못했습니다.', fields);
    else this.log.debug('queue.job_blocked', '작업이 배정되지 못했습니다.', fields);
  }

  private noteExternalBlocked(job: JobRow): void {
    if (this.externalNotified.has(job.id)) return;
    this.externalNotified.add(job.id);
    try {
      this.hooks.onExternalScriptBlocked?.(job);
    } catch (err) {
      this.log.error('queue.hook_failed', '스크립트 락 대기 알림 오류', { err, jobId: job.id });
    }
  }

  /** `queued` → `running`(포트 번호 배정)으로 바꾸고 실행기에 넘긴다. 실패(경쟁·유일 인덱스)면 null */
  private begin(job: JobRow, s: Snapshot): JobRow | null {
    const port = this.pickSlot(s);
    const holdsBuild = job.resource === 'build';
    if (holdsBuild && !this.buildSlots.tryAcquire(job.id)) return null;
    let ok = false;
    try {
      ok = markJobRunning(this.repo, job.id, { portSlot: port });
    } catch (err) {
      this.log.warn('queue.start_conflict', '작업을 시작하지 못했습니다(고유 인덱스).', {
        err,
        jobId: job.id,
      });
    }
    if (!ok) {
      if (holdsBuild) this.buildSlots.release(job.id);
      return null;
    }
    const running: JobRow = { ...job, state: 'running', waitReason: null, portSlot: port };
    this.log.info('queue.job_started', '작업을 배정했습니다.', {
      jobId: job.id,
      kind: job.kind,
      ticketId: job.ticketId,
    });
    try {
      this.hooks.onStarted?.(running);
    } catch (err) {
      this.log.error('queue.hook_failed', '배정 후처리 오류', { err, jobId: job.id });
    }
    void this.runner.start(running).finally(() => {
      try {
        this.hooks.onFinished?.(running);
      } catch (err) {
        this.log.error('queue.hook_failed', '작업 종료 후처리 오류', { err, jobId: job.id });
      }
      this.buildSlots.release(job.id);
      this.trigger();
    });
    return running;
  }

  /** 대기 중인 작업이 왜 못 가는지(`queue.blockedBy`, 19 10절). 대기열에 없으면 null */
  explain(jobId: string): BlockReason | null {
    const s = this.snapshot();
    const cand = this.candidates(s).find((c) => c.job.id === jobId);
    if (!cand) return null;
    const group2 = this.candidates(s).some((c) => orderGroup(c.job) === 2);
    return this.check(cand.job, s, group2);
  }
}
