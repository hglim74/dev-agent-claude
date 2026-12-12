import type { Clock } from './adapters/host/clock.js';
import type { ModuleLogger } from './logging/index.js';

// 02 8.3절: 정상 종료(SIGTERM) 순서 ① 새 작업 배정 중단 ② 각 프로세스 그룹에 SIGTERM
// ③ 20초 후 남은 그룹에 SIGKILL ④ run을 "중단됨"으로 기록하고 작업을 재개 대상으로 저장.
// 큐·엔진(Step 15~17)이 `ProcessSupervisor`를 구현해 연결한다. 지금은 아무 일도 안 하는 기본 구현을 쓴다.

export const KILL_GRACE_MS = 20_000;

export interface ProcessSupervisor {
  /** 기동 복구(02 8.3절 1~7). 새 작업 배정 전에 끝나야 한다. */
  recover(): Promise<void>;
  startAssigning(): void;
  stopAssigning(): void;
  /** 실행 중인 모든 프로세스 그룹에 신호를 보낸다. */
  signalAll(signal: 'SIGTERM' | 'SIGKILL'): void;
  /** 실행 중 프로세스가 0개가 되면 풀리는 약속(이미 0개면 즉시) */
  whenIdle(): Promise<void>;
  /** run을 "중단됨"으로 기록하고 작업을 재개 대상으로 저장 */
  recordInterrupted(): Promise<void>;
}

export class NoopSupervisor implements ProcessSupervisor {
  async recover(): Promise<void> {}
  startAssigning(): void {}
  stopAssigning(): void {}
  signalAll(): void {}
  async whenIdle(): Promise<void> {}
  async recordInterrupted(): Promise<void> {}
}

export interface ShutdownSteps {
  /** `STOPPING=1` 통지 등 */
  beforeStop?: () => Promise<void>;
  /** HTTP 서버 닫기, DB·로그 닫기 */
  closeResources: () => Promise<void>;
}

/**
 * 종료 절차를 한 번만 실행한다(여러 번 불러도 같은 약속). 단계 실패는 로그만 남기고 다음 단계로 간다.
 */
export function createShutdown(o: {
  supervisor: ProcessSupervisor;
  clock: Clock;
  log: ModuleLogger;
  steps: ShutdownSteps;
  graceMs?: number;
}): (reason: string) => Promise<void> {
  let running: Promise<void> | null = null;
  const grace = o.graceMs ?? KILL_GRACE_MS;
  const guard = async (name: string, fn: () => unknown): Promise<void> => {
    try {
      await fn();
    } catch (err) {
      o.log.error('server.shutdown_step_failed', `종료 단계 실패: ${name}`, { err, step: name });
    }
  };
  return (reason) => {
    running ??= (async () => {
      o.log.info('server.stopping', '서버 종료를 시작합니다.', { reason });
      await guard('notify', () => o.steps.beforeStop?.());
      await guard('stopAssigning', () => o.supervisor.stopAssigning());
      await guard('sigterm', () => o.supervisor.signalAll('SIGTERM'));
      let timer: { cancel(): void } | null = null;
      const timedOut = new Promise<'timeout'>((resolve) => {
        timer = o.clock.setTimer(() => resolve('timeout'), grace);
      });
      const idle = o.supervisor.whenIdle().then(() => 'idle' as const);
      const outcome = await Promise.race([idle, timedOut]);
      (timer as { cancel(): void } | null)?.cancel();
      if (outcome === 'timeout') {
        o.log.warn('server.sigkill', `${grace / 1000}초 안에 끝나지 않아 SIGKILL을 보냅니다.`);
        await guard('sigkill', () => o.supervisor.signalAll('SIGKILL'));
      }
      await guard('recordInterrupted', () => o.supervisor.recordInterrupted());
      await guard('closeResources', () => o.steps.closeResources());
      o.log.info('server.stopped', '서버를 종료했습니다.');
    })();
    return running;
  };
}
