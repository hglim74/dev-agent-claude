import type { Clock, TimerHandle } from '../adapters/host/clock.js';
import {
  clearResourcePauseMark,
  getOpenLimitEvent,
  getServerState,
  getTicket,
  listJobsByState,
  listProjects,
  listResourcePausedJobs,
  listRunningJobs,
  promoteJob,
  resumeResourcePausedJob,
  setJobProtectedUntil,
  setServerState,
  type JobRow,
  type RepoDeps,
  type ResourcePauseInput,
} from '../db/repos/index.js';
import type { EventBus } from '../events/bus.js';
import type { ModuleLogger } from '../logging/index.js';
import { ResourceJudge, type Judgment, type PauseCause } from './judge.js';
import {
  selectPauseTargets,
  type PauseCandidate,
  type PauseStage,
  type Priority,
} from './pause-select.js';
import type { LinuxResourceProbe, ResourceReading } from './probe-linux.js';
import {
  PAUSE_OBSERVE_MS,
  PROMOTE_AFTER_MS,
  PROMOTE_AFTER_PAUSES,
  PROTECT_MS,
  PROTECT_PROMOTED_MS,
  RESUME_INTERVAL_MS,
  SAMPLE_INTERVAL_MS,
  START_RESERVE_GIB,
  START_RESERVE_WINDOW_MS,
  WAIT_ALERT_MS,
  readThresholds,
  type ResourceThresholds,
} from './thresholds.js';

// 19 5~8절: 5초 표본 → 판정 → 일시정지(1개씩)·재개(30초에 1개)·승격·60분 알림. 스케줄러에는 `allowsAssignment`로
// 배정 조건(6.1절 + 8.3절 시작 보장)을 알려 준다. 프로세스를 직접 죽이지 않고 `PauseExecutor`에 맡긴다.

export interface PauseExecutor {
  /** 실행 중 작업을 SIGTERM으로 멈추고 `waiting(resource)`로 기록하게 한다. 실행 중이 아니면 false */
  pauseForResource(jobId: string, info: ResourcePauseInput): boolean;
}

export interface MonitorHooks {
  /** 재개로 `queued`가 된 직후(티켓 `waitingFor=none`, T-C-12, 코멘트). `pausedMs`는 멈춰 있던 시간 */
  onResumed?(job: JobRow, pausedMs: number): void;
  /** 60분 대기 알림(1회, `action_required`) */
  onLongWait?(job: JobRow, info: { memoryGiB: number | null }): void;
}

export interface ResourceMonitorOptions {
  repo: RepoDeps;
  clock: Clock;
  log: ModuleLogger;
  probe: Pick<LinuxResourceProbe, 'read'>;
  executor: PauseExecutor;
  bus?: EventBus;
  /** 디스크 `D`를 잴 경로(`dataRoot`와 프로젝트 폴더). 기본은 `dataRoot`와 등록된 모든 프로젝트 폴더 */
  diskPaths: () => string[];
  thresholds?: () => ResourceThresholds;
  hooks?: MonitorHooks;
  /** 동시 실행 상한(`maxConcurrentRuns`·`maxConcurrentBuilds`). 기본 2·1 */
  limits?: () => { maxConcurrentRuns: number; maxConcurrentBuilds: number };
  /** 작업이 지금 어느 단계인가(재개 지점). 기본: 명령(`build`·`test`)은 `command`, 그 외 `claude` */
  stageOf?: (job: JobRow) => PauseStage;
  /** 작업이 릴리즈 티켓 소속인가(릴리즈의 `build`·`test`는 정지 금지). 기본: 티켓 유형이 `release` */
  isRelease?: (job: JobRow) => boolean;
  /** 자원이 회복돼 재개할 수 있게 되면 배정을 즉시 시도하도록 알린다 */
  wake?: () => void;
  intervalMs?: number;
}

export interface ResourceStatus {
  sampledAt: number | null;
  memory: {
    availableGiB: number | null;
    effectiveGiB: number | null;
    assign: number;
    pause: number;
    emergency: number;
    resume: number;
  };
  load: {
    value: number | null;
    cpuCount: number;
    assign: number;
    pause: number;
    resume: number;
  };
  disk: { freeGb: number | null; blocked: boolean; assign: number; pause: number; resume: number };
  slots: { ai: { running: number; max: number }; build: { running: number; max: number } };
  paused: {
    ticketKey: string;
    jobId: string;
    ticketId: string;
    pause: {
      cause: PauseCause | null;
      detail: { value: number; threshold: number } | null;
      stage: PauseStage | null;
      pausedAt: number | null;
      pauseCount: number;
      promotedAt: number | null;
    };
  }[];
}

export interface ResourceStatusProvider {
  status(): ResourceStatus;
  /** 대기 사유(`queue.blockedBy`)별 대기 작업 수 */
  queuedByReason(): Record<string, number>;
}

const PRIORITY_RANK: Record<Priority, number> = { urgent: 0, high: 1, medium: 2, low: 3 };

function flagOn(value: unknown): boolean {
  if (value === true) return true;
  if (typeof value === 'object' && value !== null) {
    const v = value as Record<string, unknown>;
    return v.on === true || v.blocked === true || v.value === true;
  }
  return false;
}

export class ResourceMonitor {
  private readonly repo: RepoDeps;
  private readonly clock: Clock;
  private readonly log: ModuleLogger;
  private readonly thresholds: () => ResourceThresholds;
  private readonly judge: ResourceJudge;
  private readonly intervalMs: number;
  private timer: TimerHandle | null = null;
  private running = false;
  private sampling = false;
  private reading: ResourceReading | null = null;
  private judgment: Judgment | null = null;
  private sampledAt: number | null = null;
  private lastPauseAt = Number.NEGATIVE_INFINITY;
  private lastResumeAt = Number.NEGATIVE_INFINITY;
  /** 최근 60초 안에 시작·재개한 AI run·빌드(작업 ID → 시작 시각) */
  private readonly recentStarts = new Map<string, number>();
  /** 작업 시작 시각(정지 대상 선정의 "가장 늦게 시작한 것 먼저") */
  private readonly startedAt = new Map<string, number>();
  private readonly alerted = new Set<string>();

  constructor(private readonly o: ResourceMonitorOptions) {
    this.repo = o.repo;
    this.clock = o.clock;
    this.log = o.log;
    this.thresholds = o.thresholds ?? (() => readThresholds(o.repo));
    this.judge = new ResourceJudge(this.thresholds);
    this.intervalMs = o.intervalMs ?? SAMPLE_INTERVAL_MS;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    void this.loop();
  }

  stop(): void {
    this.running = false;
    this.timer?.cancel();
    this.timer = null;
  }

  private loop = async (): Promise<void> => {
    if (!this.running) return;
    try {
      await this.tick();
    } catch (err) {
      this.log.error('resources.tick_failed', '자원 감시 중 오류가 났습니다.', { err });
    }
    if (this.running) this.timer = this.clock.setTimer(() => void this.loop(), this.intervalMs);
  };

  // ---- 배정 쪽 ----

  /** 작업이 `running`이 된 직후(스케줄러 `onStarted`). 시작 기록과 재개 보호 시간을 건다. */
  noteStarted(job: JobRow): void {
    const now = this.clock.now();
    this.startedAt.set(job.id, now);
    if (job.resource !== 'other') this.recentStarts.set(job.id, now);
    if (job.pausedAt !== null) {
      // 재개 직후 5분(승격 작업은 15분) 정지 대상에서 제외하고 일시정지 표시를 지운다(19 8.2절).
      setJobProtectedUntil(
        this.repo,
        job.id,
        now + (job.promotedAt !== null ? PROTECT_PROMOTED_MS : PROTECT_MS),
      );
      clearResourcePauseMark(this.repo, job.id);
      this.alerted.delete(job.id);
    }
  }

  noteFinished(job: JobRow): void {
    this.startedAt.delete(job.id);
    this.recentStarts.delete(job.id);
  }

  private recentStartCount(now: number): number {
    let n = 0;
    for (const [id, at] of this.recentStarts) {
      if (now - at > START_RESERVE_WINDOW_MS) this.recentStarts.delete(id);
      else n++;
    }
    return n;
  }

  /**
   * 스케줄러 `resourcesAllow`: 6.1절 배정 조건. AI·빌드는 세 조건 모두, 그 외 작업(`merge` 등)은 디스크만 본다.
   * 표본 사이에 시작한 작업의 메모리 몫은 지금 시각으로 다시 뺀다. 8.3절 시작 보장(실행 중 ai·build 0개, M ≥ 1.5GiB,
   * `disk_blocked` 꺼짐)이면 부하·배정 기준에 못 미쳐도 허용한다.
   */
  allowsAssignment(job: JobRow): boolean {
    const j = this.judgment;
    const r = this.reading;
    if (!j || !r) return false;
    if (job.resource === 'other' || job.kind === 'merge' || job.kind === 'merge_sub')
      return j.assignDiskOk;
    const t = this.thresholds();
    const now = this.clock.now();
    const e =
      r.memoryGiB === null ? null : r.memoryGiB - START_RESERVE_GIB * this.recentStartCount(now);
    const normal = e !== null && e >= t.memory.assignGiB && j.assignLoadOk && j.assignDiskOk;
    if (normal) return true;
    const aiBuildRunning = listRunningJobs(this.repo).filter((x) => x.resource !== 'other').length;
    const diskBlocked = flagOn(getServerState(this.repo, 'disk_blocked')?.value);
    return aiBuildRunning === 0 && j.memoryAboveFloor && !diskBlocked;
  }

  // ---- 5초 표본 ----

  /** 표본 1회: 읽기 → 판정 → 정지·재개·승격·알림. 시험은 이것을 직접 부른다. */
  async tick(): Promise<void> {
    if (this.sampling) return;
    this.sampling = true;
    try {
      const reading = await this.o.probe.read(this.o.diskPaths());
      const now = this.clock.now();
      if (reading.failed.length > 0) {
        this.log.warn('resources.sample_failed', '자원 표본을 읽지 못했습니다.', {
          failed: reading.failed,
        });
      }
      const diskBlockedPrev = flagOn(getServerState(this.repo, 'disk_blocked')?.value);
      const judgment = this.judge.ingest({
        reading,
        recentStarts: this.recentStartCount(now),
        diskBlocked: diskBlockedPrev,
      });
      this.reading = reading;
      this.judgment = judgment;
      this.sampledAt = now;
      if (judgment.diskBlocked !== diskBlockedPrev) this.setDiskBlocked(judgment.diskBlocked);
      this.act(now, judgment, reading);
    } finally {
      this.sampling = false;
    }
  }

  private setDiskBlocked(on: boolean): void {
    setServerState(this.repo, 'disk_blocked', { on });
    // 정리기(20)가 이 이벤트를 구독한다(자원 감시 → 정리기 전달은 이벤트 버스).
    this.o.bus?.publish({
      type: on ? 'resource.disk_low' : 'resource.disk_recovered',
      data: { freeGb: this.reading?.diskFreeGb ?? null },
    });
    this.log.warn(
      on ? 'resources.disk_blocked' : 'resources.disk_unblocked',
      on
        ? '디스크 여유가 부족해 새 작업 배정을 멈춥니다.'
        : '디스크 여유가 회복돼 배정을 재개합니다.',
    );
  }

  private candidates(): PauseCandidate[] {
    const out: PauseCandidate[] = [];
    for (const job of listRunningJobs(this.repo)) {
      if (job.resource === 'other') continue;
      const ticket = getTicket(this.repo, job.ticketId);
      const root = (ticket?.parentId ? getTicket(this.repo, ticket.parentId) : undefined) ?? ticket;
      out.push({
        jobId: job.id,
        kind: job.kind,
        resource: job.resource,
        releaseTicket: this.o.isRelease ? this.o.isRelease(job) : ticket?.type === 'release',
        stage: this.o.stageOf
          ? this.o.stageOf(job)
          : job.kind === 'build' || job.kind === 'test'
            ? 'command'
            : 'claude',
        priority: (root?.priority ?? 'medium') as Priority,
        startedAt: this.startedAt.get(job.id) ?? job.queuedAt,
        promoted: job.promotedAt !== null,
        protectedUntilAt: job.protectedUntilAt,
      });
    }
    return out;
  }

  private act(now: number, j: Judgment, r: ResourceReading): void {
    this.maintainPaused(now, r);
    if (j.pause) {
      const cause = j.pause.cause;
      const hard = cause === 'disk' || cause === 'memory_emergency';
      // 메모리·부하는 한 번에 1개를 멈추고 30초 지켜본다. 비상·디스크는 기다리지 않는다(7.1절).
      if (hard || now - this.lastPauseAt >= PAUSE_OBSERVE_MS) {
        const cands = this.candidates();
        const targets = selectPauseTargets(cands, {
          cause,
          now,
          runningAiBuild: cands.length,
        });
        let paused = 0;
        for (const t of targets) {
          const ok = this.o.executor.pauseForResource(t.jobId, {
            cause,
            detail: { value: round2(j.pause.value), threshold: j.pause.threshold },
            stage: t.stage,
          });
          if (ok) paused++;
        }
        if (paused > 0) this.lastPauseAt = now;
      }
      return; // 정지 조건이 있는 표본에서는 재개하지 않는다.
    }
    this.maybeResume(now, j);
  }

  /** 승격(30분 또는 3회 정지)과 60분 알림 */
  private maintainPaused(now: number, r: ResourceReading): void {
    for (const job of listResourcePausedJobs(this.repo)) {
      if (
        job.promotedAt === null &&
        ((job.pausedAt !== null && now - job.pausedAt >= PROMOTE_AFTER_MS) ||
          job.pauseCount >= PROMOTE_AFTER_PAUSES)
      ) {
        promoteJob(this.repo, job.id);
      }
      if (
        job.resourceWaitSinceAt !== null &&
        now - job.resourceWaitSinceAt >= WAIT_ALERT_MS &&
        !this.alerted.has(job.id)
      ) {
        this.alerted.add(job.id);
        try {
          this.o.hooks?.onLongWait?.(job, { memoryGiB: r.memoryGiB });
        } catch (err) {
          this.log.error('resources.hook_failed', '60분 대기 알림 오류', { err, jobId: job.id });
        }
      }
    }
  }

  /** 재개 순서: 승격 → 우선순위 높은 것 → 먼저 멈춘 것(19 8.1절) */
  private resumeOrder(a: JobRow, b: JobRow): number {
    const pa = a.promotedAt !== null ? 0 : 1;
    const pb = b.promotedAt !== null ? 0 : 1;
    if (pa !== pb) return pa - pb;
    const ta = getTicket(this.repo, a.ticketId);
    const tb = getTicket(this.repo, b.ticketId);
    const ra = PRIORITY_RANK[(ta?.priority ?? 'medium') as Priority];
    const rb = PRIORITY_RANK[(tb?.priority ?? 'medium') as Priority];
    if (ra !== rb) return ra - rb;
    return (a.pausedAt ?? 0) - (b.pausedAt ?? 0);
  }

  private maybeResume(now: number, j: Judgment): void {
    if (now - this.lastResumeAt < RESUME_INTERVAL_MS) return;
    const paused = listResourcePausedJobs(this.repo);
    if (paused.length === 0) return;
    const flag = (k: string): boolean => flagOn(getServerState(this.repo, k)?.value);
    if (flag('dispatch_paused')) return;
    const limitOpen = getOpenLimitEvent(this.repo) !== undefined;
    // 최소 1개 진행(8.3절 시작 쪽): 실행 중 ai·build가 0개이고 M ≥ 1.5GiB, disk_blocked 꺼짐이면 재개 기준에 못 미쳐도 1개를 재개한다.
    const aiBuildRunning = listRunningJobs(this.repo).filter((x) => x.resource !== 'other').length;
    const guaranteed = aiBuildRunning === 0 && j.memoryAboveFloor && !flag('disk_blocked');
    if (!j.resumeOk && !guaranteed) return;
    const order = paused
      .filter((p) => !(p.resource === 'ai' && limitOpen))
      .sort((a, b) => this.resumeOrder(a, b));
    const next = order[0];
    if (!next) return;
    if (!resumeResourcePausedJob(this.repo, next.id, 0)) return;
    this.lastResumeAt = now;
    // 재개한 작업도 시작 직전까지 메모리 몫을 예약한다.
    if (next.resource !== 'other') this.recentStarts.set(next.id, now);
    const fresh = listJobsByState(this.repo, 'queued').find((q) => q.id === next.id) ?? next;
    try {
      this.o.hooks?.onResumed?.(fresh, now - (next.pausedAt ?? now));
    } catch (err) {
      this.log.error('resources.hook_failed', '재개 후처리 오류', { err, jobId: next.id });
    }
    this.o.wake?.();
  }

  // ---- 조회(12 11.4절) ----

  status(): ResourceStatus {
    const t = this.thresholds();
    const r = this.reading;
    const running = listRunningJobs(this.repo);
    const lim = this.o.limits?.() ?? { maxConcurrentRuns: 2, maxConcurrentBuilds: 1 };
    return {
      sampledAt: this.sampledAt,
      memory: {
        availableGiB: r?.memoryGiB ?? null,
        effectiveGiB: this.judgment?.effectiveGiB ?? null,
        assign: t.memory.assignGiB,
        pause: t.memory.pauseGiB,
        emergency: t.memory.emergencyGiB,
        resume: t.memory.resumeGiB,
      },
      load: {
        value: r?.load ?? null,
        cpuCount: r?.cpuCount ?? 0,
        assign: t.load.assign,
        pause: t.load.pause,
        resume: t.load.resume,
      },
      disk: {
        freeGb: r?.diskFreeGb ?? null,
        blocked: flagOn(getServerState(this.repo, 'disk_blocked')?.value),
        assign: t.disk.assignGb,
        pause: t.disk.pauseGb,
        resume: t.disk.resumeGb,
      },
      slots: {
        ai: {
          running: running.filter((x) => x.resource === 'ai').length,
          max: lim.maxConcurrentRuns,
        },
        build: {
          running: running.filter((x) => x.resource === 'build').length,
          max: lim.maxConcurrentBuilds,
        },
      },
      paused: listResourcePausedJobs(this.repo).map((p) => ({
        ticketKey: getTicket(this.repo, p.ticketId)?.key ?? p.ticketId,
        jobId: p.id,
        ticketId: p.ticketId,
        pause: {
          cause: p.pauseCause,
          detail: p.pauseDetailJson
            ? (JSON.parse(p.pauseDetailJson) as { value: number; threshold: number })
            : null,
          stage: p.pauseStage,
          pausedAt: p.pausedAt,
          pauseCount: p.pauseCount,
          promotedAt: p.promotedAt,
        },
      })),
    };
  }

  /** 디스크 측정 경로: 데이터 루트와 등록된 프로젝트 폴더 */
  static pathsFrom(repo: RepoDeps, dataRoot: string): string[] {
    return [dataRoot, ...listProjects(repo).map((p) => p.folderPath)];
  }
}

function round2(v: number): number {
  return Math.round(v * 100) / 100;
}
