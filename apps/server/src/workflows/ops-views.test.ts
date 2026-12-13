import { describe, expect, it } from 'vitest';
import {
  createApproval,
  createComment,
  createDecisionRequest,
  openLimitEvent,
  type TicketRow,
} from '../db/repos/index.js';
import { makeKit, type Kit } from '../../test/harness/queue-kit.js';
import {
  buildDashboard,
  buildInbox,
  inboxTickets,
  type ResourceViewProvider,
} from './ops-views.js';

const DAY = 86_400_000;

function setCols(k: Kit, id: string, cols: Record<string, unknown>): void {
  const keys = Object.keys(cols);
  k.h.sqlite.pragma('ignore_check_constraints = ON');
  try {
    k.h.sqlite
      .prepare(`UPDATE tickets SET ${keys.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`)
      .run(...keys.map((c) => cols[c]), id);
  } finally {
    k.h.sqlite.pragma('ignore_check_constraints = OFF');
  }
}

const comment = (k: Kit, t: TicketRow, kind: 'question' | 'error' | 'note', body = 'b') =>
  createComment(k.repo, {
    ticketId: t.id,
    author: kind === 'error' ? 'system' : 'admin',
    kind: kind as never,
    body,
    source: 'web',
  }).comment;

const resources: ResourceViewProvider = {
  status: () => ({
    memory: { availableGiB: 4 },
    load: { value: 0.3 },
    disk: { freeGb: 40, blocked: false },
    slots: { ai: { running: 1, max: 2 }, build: { running: 0, max: 1 } },
  }),
  queuedByReason: () => ({ resource: 2 }),
};

async function scene() {
  const k = await makeKit();
  const p1 = k.project('alpha');
  const p2 = k.project('beta');
  k.clock.advance(40 * DAY);
  const now = k.clock.now();

  // 응답 대기 5종
  const ans = k.ticket(p1.id, { priority: 'high' });
  const q = comment(k, ans, 'question');
  createDecisionRequest(k.repo, {
    ticketId: ans.id,
    questionCommentId: q.id,
    mode: 'ask',
    stage: 's',
    summary: 'x'.repeat(300),
    options: [{ no: 1, text: 'a', recommended: true }],
  });
  setCols(k, ans.id, { waiting_for: 'answer', waiting_since_at: now - 5000 });

  const apr = k.ticket(p1.id, { priority: 'high' });
  const aq = comment(k, apr, 'question');
  createApproval(k.repo, {
    ticketId: apr.id,
    kind: 'spec',
    requestCommentId: aq.id,
    commitSha: 'abc',
    criteria: ['c'],
  });
  setCols(k, apr.id, { waiting_for: 'approval', waiting_since_at: now - 9000 });

  const act = k.ticket(p1.id, { priority: 'urgent' });
  comment(k, act, 'error', 'e'.repeat(250));
  setCols(k, act.id, { waiting_for: 'action', hold_reason: 'failed' });

  const hold = k.ticket(p2.id, { priority: 'low' });
  setCols(k, hold.id, {
    waiting_for: 'action',
    hold_reason: 'paused',
    waiting_since_at: now - 100,
  });

  const bare = k.ticket(p2.id, { priority: 'low' });
  setCols(k, bare.id, { waiting_for: 'answer', waiting_since_at: now - 100 });

  // 완료 티켓
  const d1 = k.ticket(p1.id);
  setCols(k, d1.id, { status: 'done', resolution: 'completed', completed_at: now - DAY });
  const d2 = k.ticket(p1.id);
  setCols(k, d2.id, { status: 'done', resolution: 'completed', completed_at: now - 20 * DAY });
  const d3 = k.ticket(p2.id);
  setCols(k, d3.id, { status: 'done', resolution: 'completed', completed_at: null });
  const sub = k.ticket(p1.id, { type: 'subtask', parentId: d1.id, planOrder: 1 } as never);
  void sub;

  // 작업·run
  const j = k.job(k.ticket(p1.id));
  const { run } = k.running(j);
  const j2 = k.job(k.ticket(p2.id), { resource: 'build' });
  k.running(j2, false);
  k.job(k.ticket(p2.id));
  for (const [status, cost] of [
    ['succeeded', 1.5],
    ['failed', null],
  ] as const) {
    const jj = k.job(k.ticket(p1.id));
    const r = k.running(jj).run!;
    k.h.sqlite
      .prepare('UPDATE runs SET status = ?, cost_usd = ?, ended_at = ? WHERE id = ?')
      .run(status, cost, now, r.id);
  }
  void run;

  // 자가 장애
  const inc = k.incident(p1.id);
  setCols(k, inc.id, {
    status: 'done',
    resolution: 'completed',
    completed_at: now,
    grade: 'high',
    server_grade: 'high',
    apply_state: 'approval_waiting',
  });
  const inc2 = k.incident(p1.id);
  setCols(k, inc2.id, { grade: null });
  return { k, p1, p2 };
}

describe('ops-views 분기', () => {
  it('응답 대기 목록: 5종 사유와 정렬', async () => {
    const { k, p1 } = await scene();
    const inbox = buildInbox(k.repo);
    expect(inbox.count).toBe(5);
    const sums = inbox.items.map((i) => i.requestSummary);
    expect(sums.some((s) => s.endsWith('…'))).toBe(true);
    expect(sums).toContain('spec 승인 요청');
    expect(sums).toContain('조치 필요: paused');
    expect(sums).toContain('응답을 기다립니다.');
    expect(inboxTickets(k.repo, p1.id).length).toBeGreaterThan(0);
    expect(inbox.items.find((i) => i.errorCommentId)).toBeTruthy();
  });

  it('대시보드: 전체·자원 없음', async () => {
    const { k } = await scene();
    openLimitEvent(k.repo, { resumeAt: k.clock.now() + 1000, sourceText: 'x' });
    const d = buildDashboard({ repo: k.repo });
    expect(d.limit).not.toBeNull();
    expect(d.costUsd30d).toBe(1.5);
    expect(d.runSuccessRate7d).toBeCloseTo(0.5);
    expect(d.projects).not.toBeNull();
    expect(d.slots.ai.running).toBeGreaterThan(0);
    expect(d.avgLeadTimeMs).not.toBeNull();
  });

  it('대시보드: 자원 제공자와 프로젝트 범위', async () => {
    const { k, p1 } = await scene();
    const all = buildDashboard({ repo: k.repo, resources });
    expect(all.queuedByReason).toEqual({ resource: 2 });
    expect(all.resources).toMatchObject({ availableGiB: 4 });
    const scoped = buildDashboard({ repo: k.repo, resources }, p1.id);
    expect(scoped.projects).toBeNull();
    expect(scoped.selfHeal).toBeNull();
    expect(scoped.resources).toBeNull();
  });

  it('대시보드: 시스템 프로젝트 범위는 자가 장애 집계를 보인다', async () => {
    const { k, p1 } = await scene();
    k.h.sqlite.prepare('UPDATE projects SET is_system = 1 WHERE id = ?').run(p1.id);
    const d = buildDashboard({ repo: k.repo }, p1.id);
    expect(d.selfHeal).not.toBeNull();
    k.h.sqlite
      .prepare(
        "INSERT INTO self_updates (id, from_commit_sha, to_commit_sha, mode, requested_at, ended_at, result) VALUES ('u1','a','b','auto',?,?,'applied'),('u2','a','b','approved',?,?,'rolled_back')",
      )
      .run(k.clock.now(), k.clock.now(), k.clock.now(), k.clock.now());
    const all = buildDashboard({ repo: k.repo }) as {
      selfHeal: { autoApplied7d: number; rolledBack7d: number };
    };
    expect(all.selfHeal).toMatchObject({ autoApplied7d: 1, rolledBack7d: 1 });
  });

  it('대시보드: 빈 저장소', async () => {
    const k = await makeKit();
    const d = buildDashboard({ repo: k.repo });
    expect(d.waiting.longestSinceAt).toBeNull();
    expect(d.avgLeadTimeMs).toBeNull();
    expect(d.runSuccessRate7d).toBeNull();
    expect(d.costUsd30d).toBeNull();
    expect(d.limit).toBeNull();
  });

  it('응답 대기 정렬: 알 수 없는 우선순위·대기 시작 시각 없음·같은 값은 id 순', async () => {
    const k = await makeKit();
    const p = k.project('gamma');
    const a = k.ticket(p.id);
    const b = k.ticket(p.id);
    const c = k.ticket(p.id);
    for (const t of [a, b, c]) {
      setCols(k, t.id, { waiting_for: 'answer', waiting_since_at: null, priority: 'weird' });
    }
    setCols(k, c.id, { priority: 'urgent' });
    const rows = inboxTickets(k.repo);
    expect(rows[0]?.id).toBe(c.id);
    expect(rows.slice(1).map((r) => r.id)).toEqual([a.id, b.id].sort());
    setCols(k, a.id, { waiting_since_at: 5 });
    expect(inboxTickets(k.repo)[1]?.id).toBe(a.id);
  });
});
