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

  it('3·4. 예: 13(lib/db/)·15(docs)는 동시, 14·16(lib/auth.dart)은 순서 대기', () => {
    const s13 = t({ key: 'S-13', planOrder: 1, changeFiles: ['lib/db/'] });
    const s14 = t({ key: 'S-14', planOrder: 2, changeFiles: ['lib/auth.dart'] });
    const s15 = t({ key: 'S-15', planOrder: 3, changeFiles: ['docs/help.md'] });
    const s16 = t({ key: 'S-16', planOrder: 4, changeFiles: ['lib/auth.dart'] });
    const all = [s13, s14, s15, s16];
    const others = (me: DepTicket) => all.filter((x) => x.id !== me.id);
    const run = (me: DepTicket, siblings = others(me)) =>
      evaluateSubtaskStart({ ...base, ticket: me, parent, siblings });
    expect(run(s13)).toBeNull();
    expect(run(s15)).toBeNull();
    // 14는 앞선 형제와 겹치지 않으니 착수 가능(13에 대한 의존은 dependsOn이 막는다)
    expect(run(s14)).toBeNull();
    // 16은 앞선 14와 겹쳐 14가 끝날 때까지 대기
    expect(run(s16)).toMatchObject({
      reason: 'file_overlap',
      ticketKey: 'S-14',
      detail: 'S-14와 같은 파일(lib/auth.dart) — 순서 대기',
    });
    // 14가 done이 되면 착수
    expect(run(s16, [s13, { ...s14, status: 'done' }, s15])).toBeNull();
    // 뒤 순번의 open 형제는 막지 않지만, 이미 착수한 형제는 순번과 무관하게 막는다
    expect(run(s14, [{ ...s16, status: 'implementing', planOrder: 9 }])?.reason).toBe(
      'file_overlap',
    );
    expect(run(s14, [{ ...s16, planOrder: 9 }])).toBeNull();
  });

  it('changeFiles가 알 수 없으면 앞선 형제가 끝날 때까지 직렬', () => {
    const a = t({ key: 'S-1', planOrder: 1, changeFiles: ['a.ts'] });
    const b = t({ key: 'S-2', planOrder: 2, changeFiles: null });
    expect(evaluateSubtaskStart({ ...base, ticket: b, parent, siblings: [a] })).toMatchObject({
      reason: 'file_overlap',
      path: null,
    });
    expect(
      evaluateSubtaskStart({
        ...base,
        ticket: b,
        parent,
        siblings: [{ ...a, status: 'canceled' }],
      }),
    ).toBeNull();
  });

  it('5. 완료 수 + 착수 중인 하위 수가 maxSteps 미만이어야 한다', () => {
    const me = t({ key: 'S-3', changeFiles: ['c'] });
    const running = [
      t({ key: 'S-1', status: 'implementing', changeFiles: ['a'] }),
      t({ key: 'S-2', status: 'implementing', changeFiles: ['b'] }),
    ];
    const p = { ...parent, stepsSinceConfirm: 2 };
    expect(
      evaluateSubtaskStart({
        ticket: me,
        parent: p,
        siblings: running,
        dependencies: [],
        maxSteps: 5,
      }),
    ).toBeNull();
    expect(
      evaluateSubtaskStart({
        ticket: me,
        parent: p,
        siblings: running,
        dependencies: [],
        maxSteps: 4,
      }),
    ).toMatchObject({ reason: 'step_limit' });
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
