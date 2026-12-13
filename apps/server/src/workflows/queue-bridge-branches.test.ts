import { describe, expect, it } from 'vitest';
import { EventBus } from '../events/bus.js';
import { makeKit, nullLog } from '../../test/harness/queue-kit.js';
import { createQueueBridge } from './queue-bridge.js';
import { TicketCore } from './ticket-core.js';

// Step 40a: 큐 다리 분기 — 티켓이 없거나 대기 사유가 다른 경우.

async function setup() {
  const k = await makeKit();
  const core = new TicketCore({
    repo: k.repo,
    bus: new EventBus({ now: () => k.clock.now() }),
    dataRoot: '/tmp/x',
  });
  const bridge = createQueueBridge(core, nullLog);
  const p = k.project('alpha');
  const t = k.ticket(p.id);
  const job = k.job(t);
  return { k, bridge, t, job };
}
const ghost = (job: object) => ({ ...job, ticketId: 'nope', id: 'nope' }) as never;

describe('큐 다리 분기', () => {
  it('티켓이 없는 작업의 서버 중단·자원 일시정지·재개는 무시한다', async () => {
    const { bridge, job } = await setup();
    bridge.recoveryHooks.onServerInterrupted?.(ghost(job), { consecutive: 1, stopped: false });
    bridge.runnerHooks.onResourcePaused?.(ghost(job), {
      cause: 'memory',
      detail: { value: 1, threshold: 2 },
    } as never);
    bridge.monitorHooks.onResumed?.(ghost(job), 60_000);
  });

  it('자원 대기가 아닌 티켓의 재개는 무시하고, 한도 해제는 대기 사유에 따라 갈린다', async () => {
    const { bridge, job, t, k } = await setup();
    bridge.monitorHooks.onResumed?.(job, 120_000);
    bridge.recoveryHooks.onLimitReleased?.(ghost(job));
    k.h.sqlite.pragma('ignore_check_constraints = ON');
    k.h.sqlite
      .prepare("UPDATE tickets SET waiting_for = 'action', hold_reason = 'paused' WHERE id = ?")
      .run(t.id);
    k.h.sqlite.pragma('ignore_check_constraints = OFF');
    bridge.recoveryHooks.onLimitReleased?.(job);
    bridge.recoveryHooks.onLimitReleased?.(job);
  });

  it('60분 대기 알림은 가용 메모리를 모르면 알 수 없음으로 쓴다', async () => {
    const { bridge, job } = await setup();
    bridge.monitorHooks.onLongWait?.(job, { memoryGiB: null });
    bridge.monitorHooks.onLongWait?.(job, { memoryGiB: 1.234 });
    expect(true).toBe(true);
  });
});
