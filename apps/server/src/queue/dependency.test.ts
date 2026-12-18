import { describe, expect, it } from 'vitest';
import {
  evaluateSubtaskStart,
  findCycleOnAdd,
  findOverlap,
  formatCyclePath,
  parseChangeFiles,
  type DepTicket,
} from './dependency.js';

const t = (over: Partial<DepTicket> & { key: string }): DepTicket => ({
  id: over.key,
  status: 'open',
  waitingFor: 'none',
  planOrder: 1,
  requestChanged: false,
  stepsSinceConfirm: 0,
  changeFiles: [],
  ...over,
});
const parent = t({ key: 'P-1', status: 'implementing' });

describe('changeFiles 형식·겹침 (19 3.1절)', () => {
  it('올바른 형식만 받고 나머지는 "알 수 없음"(null)', () => {
    expect(parseChangeFiles(['lib/a.dart', 'lib/login/'])).toEqual(['lib/a.dart', 'lib/login/']);
    expect(parseChangeFiles('["a.ts","a.ts"]')).toEqual(['a.ts']);
    for (const bad of [
      null,
      [],
      ['/abs'],
      ['../x'],
      ['a/*.ts'],
      ['a//b'],
      [''],
      '{',
      Array.from({ length: 51 }, (_, i) => `f${i}`),
    ]) {
      expect(parseChangeFiles(bad)).toBeNull();
    }
  });

  it('같은 경로·폴더 접두어는 겹치고 비슷한 이름은 겹치지 않는다', () => {
    expect(findOverlap(['lib/auth.dart'], ['lib/auth.dart'])).toMatchObject({ unknown: false });
    expect(findOverlap(['lib/'], ['lib/db/x.dart'])?.path).toBe('lib/db/x.dart');
    expect(findOverlap(['lib/db/'], ['lib/db2/x.dart'])).toBeNull();
    expect(findOverlap(['lib/auth.dart'], ['lib/auth.dart.bak'])).toBeNull();
    expect(findOverlap(['docs/help.md'], ['lib/'])).toBeNull();
  });

  it('알 수 없음은 모두와 겹치고 decisions.md는 판정에서 뺀다', () => {
    expect(findOverlap(null, ['a'])).toEqual({ path: null, unknown: true });
    expect(findOverlap(['a'], null)?.unknown).toBe(true);
    expect(findOverlap(['decisions.md'], ['decisions.md'])).toBeNull();
    expect(findOverlap(['decisions.md', 'a.ts'], ['decisions.md', 'a.ts'])?.path).toBe('a.ts');
  });
});

describe('하위 티켓 착수 조건 (19 3.2절)', () => {
  const base = { dependencies: [], siblings: [], maxSteps: 30 };

  it('1. 상위가 implementing·none이고 request_changed가 아니어야 한다', () => {
    const me = t({ key: 'S-1' });
    for (const p of [
      t({ key: 'P-1', status: 'spec_review' }),
      t({ key: 'P-1', status: 'implementing', waitingFor: 'answer' }),
      t({ key: 'P-1', status: 'implementing', requestChanged: true }),
    ]) {
      expect(evaluateSubtaskStart({ ...base, ticket: me, parent: p })?.reason).toBe('parent_busy');
    }
    expect(evaluateSubtaskStart({ ...base, ticket: me, parent })).toBeNull();
  });

  it('2. 선행이 done이어야 하고 문구는 "선행 KEY 대기"', () => {
    const r = evaluateSubtaskStart({
      ...base,
      ticket: t({ key: 'S-2' }),
      parent,
      dependencies: [
        { key: 'S-1', status: 'implementing' },
        { key: 'S-0', status: 'done' },
      ],
    });
    expect(r).toMatchObject({ reason: 'dependency', detail: '선행 S-1 대기' });
  });

  it('3·4. 계획 순서 직렬: 앞 순서가 끝나기 전에는 파일이 겹치지 않아도 착수하지 않는다', () => {
    const s1 = t({ key: 'S-1', planOrder: 1, changeFiles: ['a/'] });
    const s2 = t({ key: 'S-2', planOrder: 2, changeFiles: ['b/'] });
    const s3 = t({ key: 'S-3', planOrder: 3, changeFiles: ['c/'] });
    const run = (me: DepTicket, all: DepTicket[]) =>
      evaluateSubtaskStart({
        ...base,
        ticket: me,
        parent,
        siblings: all.filter((x) => x.id !== me.id),
      });
    // 1이 open: 첫 순서만 착수 가능
    expect(run(s1, [s1, s2, s3])).toBeNull();
    expect(run(s2, [s1, s2, s3])).toMatchObject({
      reason: 'sequence',
      ticketKey: 'S-1',
      detail: '앞 단계 S-1 대기',
    });
    expect(run(s3, [s1, s2, s3])).toMatchObject({ reason: 'sequence', ticketKey: 'S-1' });
    // 1이 implementing(질문·실패 대기 포함): 2·3 모두 막힘
    const s1i = { ...s1, status: 'implementing' };
    expect(run(s2, [s1i, s2, s3])).toMatchObject({ reason: 'sequence', ticketKey: 'S-1' });
    // 1이 done: 2 착수 가능, 3은 2 때문에 막힘
    const s1d = { ...s1, status: 'done' };
    expect(run(s2, [s1d, s2, s3])).toBeNull();
    expect(run(s3, [s1d, s2, s3])).toMatchObject({ reason: 'sequence', ticketKey: 'S-2' });
    // 1이 canceled: 건너뛰고 2 착수 가능
    expect(run(s2, [{ ...s1, status: 'canceled' }, s2, s3])).toBeNull();
  });

  it('이미 착수한 형제는 순번과 무관하게 막고, 뒤 순번의 open 형제는 막지 않는다', () => {
    const me = t({ key: 'S-1', planOrder: 1 });
    expect(
      evaluateSubtaskStart({
        ...base,
        ticket: me,
        parent,
        siblings: [t({ key: 'S-9', planOrder: 9, status: 'implementing' })],
      }),
    ).toMatchObject({
      reason: 'sequence',
      ticketKey: 'S-9',
      detail: 'S-9 진행 중 — 순서 대기',
    });
    expect(
      evaluateSubtaskStart({
        ...base,
        ticket: me,
        parent,
        siblings: [t({ key: 'S-9', planOrder: 9 })],
      }),
    ).toBeNull();
  });

  it('planOrder가 null이면 맨 뒤로 취급한다', () => {
    const a = t({ key: 'S-1', planOrder: 5 });
    const n = t({ key: 'S-2', planOrder: null });
    expect(evaluateSubtaskStart({ ...base, ticket: n, parent, siblings: [a] })).toMatchObject({
      reason: 'sequence',
      ticketKey: 'S-1',
    });
    expect(evaluateSubtaskStart({ ...base, ticket: a, parent, siblings: [n] })).toBeNull();
  });

  it('5. 완료 수(stepsSinceConfirm)가 maxSteps 미만이어야 한다', () => {
    const me = t({ key: 'S-3', planOrder: 3 });
    const done = [
      t({ key: 'S-1', planOrder: 1, status: 'done' }),
      t({ key: 'S-2', planOrder: 2, status: 'done' }),
    ];
    const p = { ...parent, stepsSinceConfirm: 2 };
    const input = { ticket: me, parent: p, siblings: done, dependencies: [] };
    expect(evaluateSubtaskStart({ ...input, maxSteps: 3 })).toBeNull();
    expect(evaluateSubtaskStart({ ...input, maxSteps: 2 })).toMatchObject({
      reason: 'step_limit',
    });
  });

  it('이미 착수한 하위 티켓은 2~5번을 다시 보지 않는다(질문 답 뒤 재배정)', () => {
    const me = t({ key: 'S-2', status: 'implementing', changeFiles: ['a'] });
    const sib = t({ key: 'S-1', planOrder: 0, changeFiles: ['a'] });
    expect(
      evaluateSubtaskStart({ ...base, ticket: me, parent, siblings: [sib], maxSteps: 1 }),
    ).toBeNull();
  });
});

describe('순환 판정 (ERR-PAR-5)', () => {
  const edges = new Map<string, string[]>([
    ['B', ['A']], // B가 A에 의존
    ['C', ['B']],
  ]);
  it('A→B 상태에서 B→A 추가, 간접 순환, 자기 의존을 찾는다', () => {
    const ab = new Map<string, string[]>([['A', ['B']]]);
    expect(findCycleOnAdd(ab, 'B', 'A')).toEqual(['B', 'A', 'B']);
    expect(formatCyclePath(findCycleOnAdd(edges, 'A', 'C')!)).toBe('A → C → B → A');
    expect(findCycleOnAdd(edges, 'A', 'A')).toEqual(['A', 'A']);
  });
  it('순환이 없으면 null', () => {
    expect(findCycleOnAdd(edges, 'C', 'A')).toBeNull();
    expect(findCycleOnAdd(new Map(), 'X', 'Y')).toBeNull();
  });
});
