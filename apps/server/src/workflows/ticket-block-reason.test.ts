import { describe, expect, it } from 'vitest';
import { JobRunner } from '../engine/job-runner.js';
import { BuildSlots, readConcurrencyLimits } from '../queue/limits.js';
import { explainBlockReason } from '../queue/block-reason.js';
import { Scheduler } from '../queue/scheduler.js';
import { ManualExecutor, makeKit, nullLog } from '../../test/harness/queue-kit.js';
import { ticketExtras } from './dto.js';

describe('티켓 상세 queue.blockedBy 실제 사유 (Step 5)', () => {
  it('실행기 없는 작업의 티켓 상세에 사유가 나온다', async () => {
    const k = await makeKit();
    const runner = new JobRunner({ repo: k.repo, clock: k.clock, log: nullLog });
    runner.register('analyze', new ManualExecutor());
    const scheduler = new Scheduler({
      repo: k.repo,
      clock: k.clock,
      log: nullLog,
      runner,
      buildSlots: new BuildSlots(() => readConcurrencyLimits(k.repo).maxConcurrentBuilds),
      limits: () => readConcurrencyLimits(k.repo),
    });
    const p = k.project();
    const t = k.ticket(p.id);
    const j = k.job(t); // implement: 실행기 없음
    const explain = (id: string) => {
      const r = scheduler.explain(id);
      return r ? explainBlockReason(r) : null;
    };
    const x = ticketExtras(k.repo, t, false, explain);
    expect(x.queue).toMatchObject({ jobId: j.id, state: 'queued', blockedBy: 'ai_blocked' });
    expect(x.queue?.blockedDetail).toContain('실행기');
    // 설명 함수를 안 주면 기존 기본값(막힘 없음)
    expect(ticketExtras(k.repo, t, false).queue?.blockedBy).toBeNull();
  });
});
