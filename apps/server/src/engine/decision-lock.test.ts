import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  getJob,
  getOpenDecisionRequest,
  answerDecisionRequest,
  createComment,
} from '../db/repos/index.js';
import { getTestRoot } from '../../test/harness/test-root.js';
import { makeKit } from '../../test/harness/queue-kit.js';
import {
  appendDecisionEntry,
  buildAnswerResumePrompt,
  createQuestion,
  findAnswerContext,
  formatQuestionBody,
  writeDecisionRecord,
} from './decision.js';
import {
  changedLegacyPlans,
  hasChecklist,
  pendingChecklistItems,
  snapshotLegacyPlans,
} from './plan-md-compat.js';
import {
  FakeLockProbe,
  SCRIPT_LOCK_RELPATHS,
  ScriptLockManager,
  type HeldLock,
  type LockHolder,
} from './script-lock.js';

const DECISION = {
  stage: '구현',
  summary: 'spec은 서버 저장과 오프라인 로그인을 동시에 요구합니다.',
  options: [
    { no: 1, text: '오프라인 로그인을 제외', recommended: true },
    { no: 2, text: '서버 저장을 제외', recommended: false },
  ],
};

describe('의사결정 질문 (08 10절, TS-DEC)', () => {
  it('질문 코멘트·decision_requests·작업 waiting을 한 번에 만든다', async () => {
    const k = await makeKit();
    const p = k.project();
    const t = k.ticket(p.id);
    const { job } = k.running(k.job(t));
    const q = createQuestion(k.repo, { job, decision: DECISION, mode: 'ask' });
    expect(q.result).toEqual({ status: 'waiting', reason: 'answer' });
    expect(getJob(k.repo, job.id)).toMatchObject({ state: 'waiting', waitReason: 'answer' });
    expect(getOpenDecisionRequest(k.repo, t.id)?.id).toBe(q.request.id);
    expect(formatQuestionBody(DECISION)).toContain('선택지 1 (권장): 오프라인 로그인을 제외');
  });

  it('pause 모드는 wait_reason=action, 미해결 질문은 티켓당 1건', async () => {
    const k = await makeKit();
    const t = k.ticket(k.project().id);
    const { job } = k.running(k.job(t));
    expect(createQuestion(k.repo, { job, decision: DECISION, mode: 'pause' }).result.reason).toBe(
      'action',
    );
    expect(() => createQuestion(k.repo, { job, decision: DECISION, mode: 'ask' })).toThrow();
  });

  it('두 번째 답변은 조건부 갱신으로 거부된다(두 탭 동시 답변)', async () => {
    const k = await makeKit();
    const t = k.ticket(k.project().id);
    const { job } = k.running(k.job(t));
    const q = createQuestion(k.repo, { job, decision: DECISION, mode: 'ask' });
    const c1 = createComment(k.repo, {
      ticketId: t.id,
      author: 'admin',
      kind: 'answer',
      body: 'a',
      source: 'web',
    }).comment;
    const c2 = createComment(k.repo, {
      ticketId: t.id,
      author: 'admin',
      kind: 'answer',
      body: 'b',
      source: 'web',
    }).comment;
    expect(
      answerDecisionRequest(k.repo, q.request.id, { answerCommentId: c1.id, selectedOption: 1 }),
    ).toBe(true);
    expect(
      answerDecisionRequest(k.repo, q.request.id, { answerCommentId: c2.id, selectedOption: 2 }),
    ).toBe(false);
    const ctx = findAnswerContext(k.repo, t.id)!;
    expect(ctx.answerLabel).toBe('선택지 1 - 오프라인 로그인을 제외');
    expect(ctx.needsRecord).toBe(true);
    const prompt = buildAnswerResumePrompt(ctx, { portBase: 4100, portEnd: 4109 });
    expect(prompt).toContain(`질문 '${DECISION.summary}'에 대한 관리자의 답변: a`);
    expect(prompt).toContain('시험 서버 포트 범위: 4100~4109');
    expect(prompt).not.toContain('[의사결정 지침]');
  });

  it('답변 전 상태에서는 이어하기 맥락이 없다', async () => {
    const k = await makeKit();
    const t = k.ticket(k.project().id);
    const { job } = k.running(k.job(t));
    createQuestion(k.repo, { job, decision: DECISION, mode: 'ask' });
    expect(findAnswerContext(k.repo, t.id)).toBeNull();
  });
});

describe('decisions.md 기록 (08 10.2·11절)', () => {
  const entry = {
    date: '2026-12-11',
    ticketKey: 'SHOP-13',
    summary: 'spec은 서버 저장과 오프라인 로그인을 동시에 요구합니다.',
    answer: '선택지 1 - 오프라인 로그인을 제외',
  };
  it('파일이 없으면 제목을 만들고, 있으면 기존 항목을 보존한 채 끝에 덧붙인다', () => {
    const a = appendDecisionEntry(null, entry);
    expect(a.startsWith('# 의사결정 기록\n')).toBe(true);
    expect(a).toContain('## 2026-12-11 SHOP-13: spec은');
    expect(a).toContain('- 답변: 선택지 1 - 오프라인 로그인을 제외\n- 답변자: 관리자(web)');
    const b = appendDecisionEntry('# 기존\n\n- 옛 항목\n', { ...entry, ticketKey: 'SHOP-15' });
    expect(b.startsWith('# 기존\n\n- 옛 항목\n\n## 2026-12-11 SHOP-15')).toBe(true);
  });
  it('같은 항목은 두 번 쓰지 않는다', () => {
    const a = appendDecisionEntry(null, entry);
    expect(appendDecisionEntry(a, entry)).toBe(a);
  });
  it('worktree 폴더에 쓴다', async () => {
    const dir = path.join(getTestRoot().root, 'dec-wt');
    const r1 = await writeDecisionRecord(dir, entry);
    expect(r1.changed).toBe(true);
    expect((await writeDecisionRecord(dir, entry)).changed).toBe(false);
    expect(readFileSync(path.join(dir, 'decisions.md'), 'utf8')).toContain('SHOP-13');
  });
});

describe('plan.md 읽기 전용 호환 (08 11절)', () => {
  it('AI가 plan.md를 바꾸면 감지하고, 읽기만으로는 파일을 바꾸지 않는다', () => {
    const dir = path.join(getTestRoot().root, 'plan-compat');
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'plan.md'), '- [ ] Step 1: a\n- [x] Step 2: b\n');
    const before = snapshotLegacyPlans(dir);
    expect(changedLegacyPlans(before, snapshotLegacyPlans(dir))).toEqual([]);
    writeFileSync(path.join(dir, 'plan.md'), '- [x] Step 1: a\n- [x] Step 2: b\n');
    expect(changedLegacyPlans(before, snapshotLegacyPlans(dir))).toEqual(['plan.md']);
    expect(existsSync(path.join(dir, 'spec-plan.md'))).toBe(false);
  });
  it('체크리스트에서 미완료 항목만 뽑는다', () => {
    const md = '- [ ] Step 1: a\n- [x] Step 2: b\n  * [ ] Step 3: c\n';
    expect(pendingChecklistItems(md)).toEqual(['Step 1: a', 'Step 3: c']);
    expect(hasChecklist(md)).toBe(true);
    expect(hasChecklist('그냥 글')).toBe(false);
  });
});

describe('스크립트 락 (08 3.5절)', () => {
  const dir = '/work/shop';
  const lock = (i: number): string => path.join(dir, SCRIPT_LOCK_RELPATHS[i]!);

  class CountingHolder implements LockHolder {
    held: string[] = [];
    released: string[] = [];
    refuse = new Set<string>();
    async hold(p: string): Promise<HeldLock | null> {
      if (this.refuse.has(p)) return null;
      this.held.push(p);
      return { release: () => void this.released.push(p) };
    }
  }

  it('외부가 잡은 락이 있으면 busy, 파일이 없으면 검사만 하고 만들지 않는다', () => {
    const probe = new FakeLockProbe();
    const m = new ScriptLockManager({ probe, holder: new CountingHolder() });
    expect(m.externalBusy('p', dir)).toBe(false);
    probe.states.set(lock(1), 'busy');
    expect(m.externalBusy('p', dir)).toBe(true);
    expect(m.isExternalBusy('p')).toBe(true);
    probe.states.set(lock(1), 'free');
    expect(m.externalBusy('p', dir)).toBe(false);
    expect(m.isExternalBusy('p')).toBe(false);
  });

  it('참조 횟수: 첫 작업이 잡고 마지막 작업이 놓는다(2→1→0)', async () => {
    const probe = new FakeLockProbe();
    probe.states.set(lock(0), 'free');
    const holder = new CountingHolder();
    const m = new ScriptLockManager({ probe, holder });
    await m.retain('p', dir);
    await m.retain('p', dir);
    expect(holder.held).toEqual([lock(0)]);
    await m.release('p');
    expect(holder.released).toEqual([]);
    expect(m.refCount('p')).toBe(1);
    await m.release('p');
    expect(holder.released).toEqual([lock(0)]);
    expect(m.heldFiles('p')).toEqual([]);
  });

  it('서버가 잡은 파일은 외부 검사에서 건너뛰고, 새로 생긴 락 파일은 다음 retain에서 잡는다', async () => {
    const probe = new FakeLockProbe();
    probe.states.set(lock(0), 'free');
    const holder = new CountingHolder();
    const m = new ScriptLockManager({ probe, holder });
    await m.retain('p', dir);
    probe.states.set(lock(0), 'busy'); // 우리가 잡은 파일은 busy로 보여도 외부가 아니다
    expect(m.externalBusy('p', dir)).toBe(false);
    probe.states.set(lock(2), 'free');
    await m.retain('p', dir);
    expect(holder.held).toEqual([lock(0), lock(2)]);
  });

  it('외부가 먼저 잡은 파일은 잡지 못해도 실행 중 작업을 끊지 않는다', async () => {
    const probe = new FakeLockProbe();
    probe.states.set(lock(1), 'free');
    const holder = new CountingHolder();
    holder.refuse.add(lock(1));
    const m = new ScriptLockManager({ probe, holder });
    await m.retain('p', dir);
    expect(m.heldFiles('p')).toEqual([]);
    expect(m.refCount('p')).toBe(1);
  });
});
