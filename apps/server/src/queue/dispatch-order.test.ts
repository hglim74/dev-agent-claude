import { describe, expect, it } from 'vitest';
import type { JobRow } from '../db/repos/index.js';
import {
  compareCandidates,
  effectivePriority,
  orderGroup,
  sortCandidates,
  type DispatchCandidate,
} from './dispatch-order.js';
import { STARVATION_MS } from './limits.js';

const NOW = 10 * STARVATION_MS;

function job(id: string, over: Partial<JobRow> = {}): JobRow {
  return {
    id,
    projectId: 'p',
    ticketId: `t-${id}`,
    kind: 'implement',
    resource: 'ai',
    persona: 'impl_backend',
    planItemId: null,
    state: 'queued',
    waitReason: null,
    queueRank: 1,
    queuedAt: NOW - 1000,
    notBeforeAt: null,
    retryCount: 0,
    limitWaitCount: 0,
    interruptCount: 0,
    pauseCause: null,
    pauseDetailJson: null,
    pauseStage: null,
    pausedAt: null,
    pauseCount: 0,
    promotedAt: null,
    protectedUntilAt: null,
    resourceWaitSinceAt: null,
    scopeSnapshot: null,
    portSlot: null,
    payloadJson: null,
    createdAt: NOW - 1000,
    finishedAt: null,
    ...over,
  };
}

const cand = (
  id: string,
  over: Partial<JobRow> = {},
  priority: DispatchCandidate['priority'] = 'medium',
  planOrder: number | null = null,
): DispatchCandidate => ({ job: job(id, over), priority, planOrder });

const order = (list: DispatchCandidate[]): string[] =>
  sortCandidates(list, NOW).map((c) => c.job.id);

describe('배정 순서 (08 3.3절)', () => {
  it('중단 복구 → 머지 → 자원 일시정지 재개 → 일반 순이다', () => {
    const list = [
      cand('normal', {}, 'urgent'),
      cand('paused', { pausedAt: NOW - 10, pauseCause: 'memory' }, 'low'),
      cand('merge', { kind: 'merge', resource: 'other', persona: null }, 'low'),
      cand('recover', { queueRank: 0 }, 'low'),
    ];
    expect(order(list)).toEqual(['recover', 'merge', 'paused', 'normal']);
    expect(orderGroup(list[1]!.job)).toBe(2);
  });

  it('요청 티켓 priority 순 → queued_at → planOrder → id', () => {
    const list = [
      cand('low', {}, 'low'),
      cand('high', {}, 'high'),
      cand('urgent', {}, 'urgent'),
      cand('b-late', { queuedAt: NOW - 10 }, 'medium'),
      cand('a-early', { queuedAt: NOW - 500 }, 'medium'),
      cand('plan2', { queuedAt: NOW - 100 }, 'medium', 2),
      cand('plan1', { queuedAt: NOW - 100 }, 'medium', 1),
      cand('noplan-z', { queuedAt: NOW - 100 }, 'medium', null),
      cand('noplan-a', { queuedAt: NOW - 100 }, 'medium', null),
    ];
    expect(order(list)).toEqual([
      'urgent',
      'high',
      'a-early',
      'plan1',
      'plan2',
      'noplan-a',
      'noplan-z',
      'b-late',
      'low',
    ]);
  });

  it('24시간 넘게 기다린 medium·low는 high로 본다(urgent·high는 그대로)', () => {
    expect(effectivePriority('medium', NOW - STARVATION_MS - 1, NOW)).toBe('high');
    expect(effectivePriority('low', NOW - STARVATION_MS - 1, NOW)).toBe('high');
    expect(effectivePriority('low', NOW - STARVATION_MS, NOW)).toBe('low');
    expect(effectivePriority('urgent', 0, NOW)).toBe('urgent');
    const list = [
      cand('fresh-high', { queuedAt: NOW - 10 }, 'high'),
      cand('old-low', { queuedAt: NOW - STARVATION_MS - 5 }, 'low'),
    ];
    // 둘 다 high로 보이므로 먼저 등록된 old-low가 앞선다
    expect(order(list)).toEqual(['old-low', 'fresh-high']);
  });

  it('자원 일시정지 재개: 승격 → 우선순위 → 먼저 멈춘 순 → id', () => {
    const p = (id: string, pausedAt: number, promotedAt: number | null, pri: 'high' | 'low') =>
      cand(id, { pausedAt, pauseCause: 'load', promotedAt }, pri);
    const list = [
      p('late-high', NOW - 10, null, 'high'),
      p('early-low', NOW - 90, null, 'low'),
      p('promoted-low', NOW - 5, NOW - 1, 'low'),
      p('early-high-b', NOW - 50, null, 'high'),
      p('early-high-a', NOW - 50, null, 'high'),
    ];
    expect(order(list)).toEqual([
      'promoted-low',
      'early-high-a',
      'early-high-b',
      'late-high',
      'early-low',
    ]);
  });

  it('입력을 바꾸지 않고, 같은 후보는 0을 돌려 준다', () => {
    const a = cand('x');
    const list = [cand('b'), a];
    sortCandidates(list, NOW);
    expect(list[0]!.job.id).toBe('b');
    expect(compareCandidates(a, a, NOW)).toBe(0);
  });
});
