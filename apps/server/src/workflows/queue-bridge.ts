import { getTicket, resumeJob, type JobRow } from '../db/repos/index.js';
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
