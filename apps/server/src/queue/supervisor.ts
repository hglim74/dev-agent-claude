import type { Clock } from '../adapters/host/clock.js';
import type { ProcessTable } from '../adapters/host/process-table.js';
import type { RepoDeps } from '../db/repos/index.js';
import { JobRunner, type ExecutorMap, type RunnerHooks } from '../engine/job-runner.js';
import { LimitCoordinator } from '../engine/limit-wait.js';
import { recoverOnStartup, type RecoveryHooks, type RecoveryReport } from '../engine/recovery.js';
import type { EventBus } from '../events/bus.js';
import type { ProcessSupervisor } from '../lifecycle.js';
import type { ModuleLogger } from '../logging/index.js';
import {
  ResourceMonitor,
  type MonitorHooks,
  type ResourceStatusProvider,
} from '../resources/monitor.js';
import type { LinuxResourceProbe } from '../resources/probe-linux.js';
import type { ResourceThresholds } from '../resources/thresholds.js';
import { listQueuedJobs } from '../db/repos/index.js';
import {
  BuildSlots,
  readConcurrencyLimits,
  readMaxLimitWaits,
  type ConcurrencyLimits,
} from './limits.js';
import type { ListeningPorts } from '../adapters/host/listening-ports.js';
import { ParallelGate } from './parallel-gate.js';
import { Scheduler, type SchedulerHooks } from './scheduler.js';
import { explainBlockReason, type BlockExplanation } from './block-reason.js';

// 02 8.3절: 서버 수명주기(`lifecycle.ts`)가 부르는 `ProcessSupervisor`의 실제 구현.
// 복구 → 배정 시작 → (종료) 배정 중단 → SIGTERM → 유예 → SIGKILL → 중단 기록 순서를 맡는다.

export interface QueueSupervisorOptions {
  repo: RepoDeps;
  clock: Clock;
  log: ModuleLogger;
  procs: ProcessTable;
  bus?: EventBus;
  executors?: ExecutorMap;
  runnerHooks?: RunnerHooks;
  recoveryHooks?: RecoveryHooks;
  schedulerHooks?: SchedulerHooks;
  /** 19 9절: 시험 포트 범위 안에 열린 포트가 있는 번호를 건너뛴다(운영: `ProcNetListeningPorts`) */
  listeningPorts?: ListeningPorts;
  /** 있으면 자원 감시(19 5~8절)를 켠다: 5초 표본·일시정지·재개와 스케줄러의 `resourcesAllow` */
  resources?: {
    probe: Pick<LinuxResourceProbe, 'read'>;
    /** 디스크 `D`를 잴 경로(기본: 등록된 프로젝트 폴더 + 이 값) */
    dataRoot: string;
    hooks?: MonitorHooks;
    thresholds?: () => ResourceThresholds;
  };
  /** 종료 때 중단 기록 뒤에 부른다(스크립트 락 보조 프로세스 해제 등) */
  onShutdown?(): Promise<void>;
  /** 시험: 설정 대신 고정 한도 */
  limits?: () => ConcurrencyLimits;
  graceMs?: number;
  intervalMs?: number;
}

/** 스케줄러의 내부 사유 → API `queue.blockedBy`(19 10절) */
const BLOCKED_BY: Record<string, string> = {
  resources: 'resource',
  resource_paused: 'resource',
  ai_slot: 'slot',
  ai_rate: 'slot',
  slot: 'slot',
  family_running: 'parent_busy',
  file_overlap: 'file_overlap',
  subtask_start: 'parent_busy',
  external_script: 'script_lock',
  merge_running: 'merge_queue',
};

export type { MonitorHooks };

export class QueueSupervisor implements ProcessSupervisor {
  readonly runner: JobRunner;
  readonly scheduler: Scheduler;
  readonly buildSlots: BuildSlots;
  /** 사용량 한도 사건·해제 타이머(08 8.3절). 실행기가 `limit_reached`로 판정하면 `handle()`을 부른다 */
  readonly limitCoordinator: LimitCoordinator;
  /** 자원 감시(`resources` 옵션이 있을 때만) */
  readonly resourceMonitor: ResourceMonitor | null = null;
  lastRecovery: RecoveryReport | null = null;

  /** 등록된 실행기 종류(정렬) */
  executorKinds(): string[] {
    return this.runner.kinds().sort();
  }
  private unsubscribe: (() => void) | null = null;

  constructor(private readonly o: QueueSupervisorOptions) {
    const limits = o.limits ?? (() => readConcurrencyLimits(o.repo));
    this.buildSlots = new BuildSlots(() => limits().maxConcurrentBuilds);
    // 스케줄러는 러너보다 나중에 만들어지므로 종료 후처리는 한 단계 늦게 연결한다.
    const settledHook: RunnerHooks = {
      ...o.runnerHooks,
      onSettled: (id) => {
        o.runnerHooks?.onSettled?.(id);
        this.scheduler.trigger();
      },
    };
    this.runner = new JobRunner({
      repo: o.repo,
      clock: o.clock,
      log: o.log,
      executors: o.executors,
      hooks: settledHook,
      acquireBuildSlot: (owner) => this.buildSlots.acquire(owner),
      graceMs: o.graceMs,
    });
    const gate = new ParallelGate(o.repo);
    const base: SchedulerHooks = {
      subtaskStartBlock: (_job, ticket) => {
        const b = gate.subtaskBlock(ticket);
        if (!b) return null;
        return b.reason === 'dependency' || b.reason === 'sequence'
          ? 'dependency'
          : 'subtask_start';
      },
      ...o.schedulerHooks,
    };
    let hooks = base;
    if (o.resources) {
      const res = o.resources;
      const monitor = new ResourceMonitor({
        repo: o.repo,
        clock: o.clock,
        log: o.log,
        probe: res.probe,
        executor: this.runner,
        bus: o.bus,
        diskPaths: () => ResourceMonitor.pathsFrom(o.repo, res.dataRoot),
        hooks: res.hooks,
        thresholds: res.thresholds,
        limits,
        wake: () => this.scheduler.trigger(),
      });
      this.resourceMonitor = monitor;
      hooks = {
        ...base,
        resourcesAllow: (job) => monitor.allowsAssignment(job),
        onStarted: (job) => {
          monitor.noteStarted(job);
          base.onStarted?.(job);
        },
        onFinished: (job) => {
          monitor.noteFinished(job);
          base.onFinished?.(job);
        },
      };
    }
    this.scheduler = new Scheduler({
      repo: o.repo,
      clock: o.clock,
      log: o.log,
      runner: this.runner,
      buildSlots: this.buildSlots,
      limits,
      hooks,
      listeningPorts: o.listeningPorts,
      intervalMs: o.intervalMs,
    });
    this.limitCoordinator = new LimitCoordinator({
      repo: o.repo,
      clock: o.clock,
      log: o.log,
      maxLimitWaits: () => readMaxLimitWaits(o.repo),
      hooks: {
        onLimitReleased: o.recoveryHooks?.onLimitReleased,
        wake: () => this.scheduler.trigger(),
      },
    });
  }

  async recover(): Promise<void> {
    this.lastRecovery = await recoverOnStartup({
      repo: this.o.repo,
      clock: this.o.clock,
      log: this.o.log,
      procs: this.o.procs,
      hooks: this.o.recoveryHooks,
      graceMs: this.o.graceMs,
    });
    // 복구가 닫지 않은(아직 해제 시각 전인) 한도 사건은 타이머를 다시 건다.
    this.limitCoordinator.arm();
    // 첫 배정 전에 자원 표본을 한 번 읽어 둔다(표본이 없으면 배정하지 않는다, 19 5절).
    try {
      await this.resourceMonitor?.tick();
    } catch (err) {
      this.o.log.warn('resources.first_sample_failed', '첫 자원 표본을 읽지 못했습니다.', { err });
    }
  }

  startAssigning(): void {
    // 서비스가 티켓 전이로 작업을 등록·재개하면 바로 배정을 시도한다(5초를 기다리지 않는다).
    this.unsubscribe ??= this.o.bus
      ? this.o.bus.subscribe((e) => {
          if (e.type === 'ticket.updated' || e.type === 'ticket.created') this.scheduler.trigger();
          else if (e.type === 'job.stop_requested') {
            const jobId = (e.data as { jobId?: string } | undefined)?.jobId;
            if (jobId) this.runner.stop(jobId);
          }
        })
      : null;
    this.scheduler.start();
    this.resourceMonitor?.start();
  }

  /** 12 11.4절 `GET /system/resources`의 데이터 원본. 자원 감시가 꺼져 있으면 null */
  get resourceProvider(): ResourceStatusProvider | null {
    const m = this.resourceMonitor;
    if (!m) return null;
    return { status: () => m.status(), queuedByReason: () => this.queuedByReason() };
  }

  /** 대기 중 작업 1건의 실제 막힘 사유(티켓 상세 `queue.blockedBy`). 막히지 않았거나 대기열에 없으면 null */
  explainJob(jobId: string): BlockExplanation | null {
    const reason = this.scheduler.explain(jobId);
    return reason ? explainBlockReason(reason) : null;
  }

  /** 대기 중 작업의 `queue.blockedBy`(19 10절) 집계 */
  queuedByReason(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const job of listQueuedJobs(this.o.repo)) {
      const reason = this.scheduler.explain(job.id);
      if (!reason) continue;
      const key = BLOCKED_BY[reason] ?? reason;
      out[key] = (out[key] ?? 0) + 1;
    }
    return out;
  }

  stopAssigning(): void {
    this.resourceMonitor?.stop();
    this.limitCoordinator.stop();
    this.scheduler.stop();
  }

  signalAll(signal: 'SIGTERM' | 'SIGKILL'): void {
    this.runner.signalAll(signal);
  }

  whenIdle(): Promise<void> {
    return this.runner.whenIdle();
  }

  async recordInterrupted(): Promise<void> {
    this.unsubscribe?.();
    this.unsubscribe = null;
    await this.runner.recordInterrupted();
    await this.o.onShutdown?.();
  }
}
