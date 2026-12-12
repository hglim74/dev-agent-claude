import {
  getProject,
  getTicket,
  resumeJob,
  retargetWaitingJob,
  type JobRow,
  type RepoDeps,
} from '../db/repos/index.js';
import type { ScriptLockManager } from '../engine/script-lock.js';
import type { SchedulerHooks } from '../queue/scheduler.js';
import type { RecoveryHooks } from '../engine/recovery.js';
import type { RunnerHooks } from '../engine/job-runner.js';
import type { ModuleLogger } from '../logging/index.js';
import { Outbox, type TicketCore } from './ticket-core.js';

// 큐·엔진(`queue/`·`engine/`)은 workflows를 import할 수 없으므로(02 6.2절), 작업 쪽 사건을 티켓 전이로 잇는
// 일은 이 다리가 한다. 서버 중단은 T-C-07, 한도 해제는 T-C-03의 재개(`limit_resumed`)다.

export interface QueueBridge {
  runnerHooks: RunnerHooks;
  recoveryHooks: RecoveryHooks;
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

  return {
    runnerHooks: { onServerInterrupted },
    recoveryHooks: { onServerInterrupted, onLimitReleased },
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
