import {
  createNotification,
  getProject,
  getServerState,
  getTicket,
  resumeJob,
  retargetWaitingJob,
  setJobWaitReason,
  setServerState,
  type JobRow,
  type RepoDeps,
  type ResourcePauseInput,
} from '../db/repos/index.js';
import type { ScriptLockManager } from '../engine/script-lock.js';
import type { SchedulerHooks } from '../queue/scheduler.js';
import type { MonitorHooks } from '../queue/supervisor.js';
import type { RecoveryHooks } from '../engine/recovery.js';
import type { RunnerHooks } from '../engine/job-runner.js';
import type { ModuleLogger } from '../logging/index.js';
import { Outbox, type TicketCore } from './ticket-core.js';

// 큐·엔진(`queue/`·`engine/`)은 workflows를 import할 수 없으므로(02 6.2절), 작업 쪽 사건을 티켓 전이로 잇는
// 일은 이 다리가 한다. 서버 중단은 T-C-07, 한도 해제는 T-C-03의 재개(`limit_resumed`)다.

const AI_BLOCKED_KEY = 'ai_blocked';
/** 실행 환경 오류가 켠 `ai_blocked`의 source. 기동 때 이 source의 차단만 푼다(main.ts) */
export const ENV_BLOCK_SOURCE = 'environment';

export interface QueueBridge {
  runnerHooks: RunnerHooks;
  recoveryHooks: RecoveryHooks;
  /** 자원 재개(T-C-12)·60분 대기 알림을 티켓에 잇는다 */
  monitorHooks: MonitorHooks;
}

const CAUSE_LABEL: Record<NonNullable<JobRow['pauseCause']>, { name: string; unit: string }> = {
  memory: { name: '가용 메모리', unit: 'GiB' },
  memory_emergency: { name: '가용 메모리', unit: 'GiB' },
  load: { name: 'CPU 부하', unit: '' },
  disk: { name: '디스크 여유', unit: 'GB' },
};

/** 19 7.2절 시스템 코멘트 문구 */
export function resourcePauseText(info: ResourcePauseInput): string {
  const l = CAUSE_LABEL[info.cause];
  return `자원 일시정지: ${l.name} ${info.detail.value}${l.unit}(기준 ${info.detail.threshold}${l.unit}). 회복되면 자동으로 이어갑니다.`;
}

function minutesText(ms: number): string {
  return `${Math.max(0, Math.round(ms / 60_000))}분`;
}

export function createQueueBridge(core: TicketCore, log: ModuleLogger): QueueBridge {
  const onServerInterrupted = (
    job: JobRow,
    info: { consecutive: number; stopped: boolean },
  ): void => {
    const outbox = new Outbox();
    try {
      core.tx((r) => {
        const row = getTicket(r, job.ticketId);
        if (!row) return;
        core.applyTransition(
          r,
          row,
          { type: 'server_interrupted', consecutive: info.consecutive },
          core.buildContext(r, row),
          { userId: null, outbox },
        );
        core.systemComment(
          r,
          row.id,
          info.stopped
            ? `서버 중단이 연속 ${info.consecutive}회 발생해 자동 재개를 멈췄습니다. 원인을 확인한 뒤 "재시도"하세요.`
            : '서버가 중단되어 실행이 끊겼습니다. 재시도 횟수는 쓰지 않고 이어서 실행합니다.',
        );
      });
      core.flush(outbox);
    } catch (err) {
      // 티켓이 이미 취소·종료됐거나 상태가 맞지 않으면 전이 없이 작업 상태만 남는다.
      log.warn('queue.bridge_interrupt_failed', '서버 중단을 티켓에 반영하지 못했습니다.', {
        err,
        jobId: job.id,
        ticketId: job.ticketId,
      });
    }
  };

  // 08 7.4절·ERR-AUTH-1~3: 실행 환경 오류(인증 실패 등). `ai_blocked`(source `environment`)를 켜 AI 배정을 멈추고,
  // 작업은 재시도 횟수 없이 큐에 남는다(3회 연속이면 조치 대기). 차단은 서버 재시작 때 풀린다(`claude.env`를 다시 읽는다).
  const onEnvironmentInterrupted = (
    job: JobRow,
    info: { consecutive: number; stopped: boolean; reason: string },
  ): void => {
    try {
      const cur = getServerState(core.repo, AI_BLOCKED_KEY);
      if (cur === undefined) {
        setServerState(core.repo, AI_BLOCKED_KEY, {
          blocked: true,
          source: ENV_BLOCK_SOURCE,
          reason: info.reason,
          at: core.repo.clock.now(),
        });
        createNotification(core.repo, {
          event: 'action_required',
          projectId: job.projectId,
          ticketId: job.ticketId,
          title: `AI 작업을 멈췄습니다: ${info.reason}`,
          dedupeKey: `system:ai_env_blocked:${job.id}:${info.consecutive}`,
        });
      }
    } catch (err) {
      log.warn('queue.bridge_env_block_failed', 'AI 실행 환경 차단을 기록하지 못했습니다.', {
        err,
        jobId: job.id,
      });
    }
    const outbox = new Outbox();
    try {
      core.tx((r) => {
        const row = getTicket(r, job.ticketId);
        if (!row) return;
        core.applyTransition(
          r,
          row,
          { type: 'server_interrupted', consecutive: info.consecutive },
          core.buildContext(r, row),
          { userId: null, outbox },
        );
        core.systemComment(
          r,
          row.id,
          info.stopped
            ? `실행 환경 오류가 연속 ${info.consecutive}회 발생해 자동 재개를 멈췄습니다(${info.reason}). 원인을 해결한 뒤 "재시도"하세요.`
            : `실행 환경 오류로 실행이 끊겼습니다(${info.reason}). 재시도 횟수는 쓰지 않습니다. 원인(예: claude.env 토큰)을 고친 뒤 서버를 다시 시작하면 이어서 실행합니다.`,
          'error',
        );
      });
      core.flush(outbox);
    } catch (err) {
      log.warn(
        'queue.bridge_env_interrupt_failed',
        '실행 환경 오류를 티켓에 반영하지 못했습니다.',
        {
          err,
          jobId: job.id,
          ticketId: job.ticketId,
        },
      );
    }
  };

  const onLimitReleased = (job: JobRow): void => {
    const outbox = new Outbox();
    try {
      core.tx((r) => {
        const row = getTicket(r, job.ticketId);
        if (row?.waitingFor === 'limit') {
          core.applyTransition(r, row, { type: 'limit_resumed' }, core.buildContext(r, row), {
            userId: null,
            outbox,
          });
        } else if (row && row.waitingFor !== 'none') {
          // 일시정지·조치 대기 등 사람의 조치를 기다리는 티켓은 해제 시각이 되어도 재개하지 않는다(ERR-LIM-4)
          retargetWaitingJob(r, job.id, 'action');
        } else {
          resumeJob(r, job.id);
        }
      });
      core.flush(outbox);
    } catch (err) {
      log.warn('queue.bridge_limit_failed', '한도 해제를 티켓에 반영하지 못했습니다.', {
        err,
        jobId: job.id,
      });
    }
  };

  // 19 7.2절: 티켓 `waitingFor=resource`(`status` 유지, T-C-11)와 `system` 코멘트
  const onResourcePaused = (job: JobRow, info: ResourcePauseInput): void => {
    const outbox = new Outbox();
    try {
      core.tx((r) => {
        const row = getTicket(r, job.ticketId);
        if (!row) return;
        try {
          core.applyTransition(r, row, { type: 'resource_pause' }, core.buildContext(r, row), {
            userId: null,
            outbox,
          });
        } catch {
          // 사람의 일시정지 등으로 전이가 거부되면 자동 재개하지 않도록 조치 대기로 둔다(19 7.2절).
          setJobWaitReason(r, job.id, 'action');
          return;
        }
        core.systemComment(r, row.id, resourcePauseText(info), 'note', {
          resourcePause: true,
          jobId: job.id,
        });
      });
      core.flush(outbox);
    } catch (err) {
      log.warn(
        'queue.bridge_resource_pause_failed',
        '자원 일시정지를 티켓에 반영하지 못했습니다.',
        {
          err,
          jobId: job.id,
        },
      );
    }
  };

  const onResumed = (job: JobRow, pausedMs: number): void => {
    const outbox = new Outbox();
    try {
      core.tx((r) => {
        const row = getTicket(r, job.ticketId);
        if (!row || row.waitingFor !== 'resource') return;
        core.applyTransition(r, row, { type: 'resource_resume' }, core.buildContext(r, row), {
          userId: null,
          outbox,
        });
        core.systemComment(
          r,
          row.id,
          `자원 회복으로 재개합니다(일시정지 ${minutesText(pausedMs)}).`,
        );
      });
      core.flush(outbox);
    } catch (err) {
      log.warn('queue.bridge_resource_resume_failed', '자원 재개를 티켓에 반영하지 못했습니다.', {
        err,
        jobId: job.id,
      });
    }
  };

  const onLongWait = (job: JobRow, info: { memoryGiB: number | null }): void => {
    try {
      const mem =
        info.memoryGiB === null ? '알 수 없음' : `${Math.round(info.memoryGiB * 10) / 10}GiB`;
      createNotification(core.repo, {
        event: 'action_required',
        projectId: job.projectId,
        ticketId: job.ticketId,
        title: `자원 부족으로 60분째 대기 중입니다(가용 메모리 ${mem}).`,
        dedupeKey: `resource_wait:${job.id}:${job.pauseCount}`,
      });
    } catch (err) {
      log.warn('queue.bridge_resource_alert_failed', '60분 대기 알림을 만들지 못했습니다.', {
        err,
        jobId: job.id,
      });
    }
  };

  return {
    runnerHooks: { onServerInterrupted, onEnvironmentInterrupted, onResourcePaused },
    recoveryHooks: { onServerInterrupted, onLimitReleased },
    monitorHooks: { onResumed, onLongWait },
  };
}

/**
 * 08 3.5절: 스크립트 락을 스케줄러에 잇는다. 배정 직전 외부 프로세스의 락을 확인하고(잡혀 있으면 그 프로젝트의 새 작업 보류),
 * 작업 실행 중에는 프로젝트 단위 참조 횟수로 락 파일을 잡는다. 처음 막힌 작업에는 "외부 스크립트 실행 중" 시스템 코멘트를
 * 1회 남긴다(실패 횟수·알림 없음).
 */
export function createScriptLockHooks(
  core: TicketCore,
  repo: RepoDeps,
  locks: ScriptLockManager,
  log: ModuleLogger,
): Pick<
  SchedulerHooks,
  'externalScriptBusy' | 'onStarted' | 'onFinished' | 'onExternalScriptBlocked'
> {
  const dirOf = (projectId: string): string | null =>
    getProject(repo, projectId)?.folderPath ?? null;
  return {
    externalScriptBusy: (project) => locks.externalBusy(project.id, project.folderPath),
    onStarted: (job) => {
      const dir = dirOf(job.projectId);
      if (dir) void locks.retain(job.projectId, dir);
    },
    onFinished: (job) => {
      void locks.release(job.projectId);
    },
    onExternalScriptBlocked: (job) => {
      try {
        core.tx((r) => {
          core.systemComment(
            r,
            job.ticketId,
            '외부 스크립트(run_plan·generate_spec·loop_task)가 이 프로젝트 폴더를 사용 중이라 작업 배정을 보류합니다. 끝나면 자동으로 이어서 배정합니다.',
            'note',
            { scriptLock: true, jobId: job.id },
          );
        });
      } catch (err) {
        log.warn('queue.script_lock_comment_failed', '락 대기 코멘트를 남기지 못했습니다.', {
          err,
          jobId: job.id,
        });
      }
    },
  };
}
