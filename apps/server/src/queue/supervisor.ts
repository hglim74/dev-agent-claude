import type { Clock } from '../adapters/host/clock.js';
import type { ProcessTable } from '../adapters/host/process-table.js';
import type { RepoDeps } from '../db/repos/index.js';
import { JobRunner, type ExecutorMap, type RunnerHooks } from '../engine/job-runner.js';
import { recoverOnStartup, type RecoveryHooks, type RecoveryReport } from '../engine/recovery.js';
import type { EventBus } from '../events/bus.js';
import type { ProcessSupervisor } from '../lifecycle.js';
import type { ModuleLogger } from '../logging/index.js';
import { BuildSlots, readConcurrencyLimits, type ConcurrencyLimits } from './limits.js';
import { Scheduler, type SchedulerHooks } from './scheduler.js';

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
  /** 시험: 설정 대신 고정 한도 */
  limits?: () => ConcurrencyLimits;
  graceMs?: number;
  intervalMs?: number;
}

export class QueueSupervisor implements ProcessSupervisor {
  readonly runner: JobRunner;
  readonly scheduler: Scheduler;
  readonly buildSlots: BuildSlots;
  lastRecovery: RecoveryReport | null = null;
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
    this.scheduler = new Scheduler({
      repo: o.repo,
      clock: o.clock,
      log: o.log,
      runner: this.runner,
      buildSlots: this.buildSlots,
      limits,
      hooks: o.schedulerHooks,
      intervalMs: o.intervalMs,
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
  }

  stopAssigning(): void {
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
  }
}
