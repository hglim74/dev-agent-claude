import { describe, expect, it } from 'vitest';
import {
  ImplPlanDataSchema,
  aiOutputJsonSchema,
  findDependencyCycle,
  normalizeImplPlan,
  parseAiOutput,
  validateSpecDocPath,
} from './ai-output.js';

const specImpact = { userBehaviorChanged: false, sensitiveChange: false, reason: '없음' };

describe('parseAiOutput 공통 구조', () => {
  it('analyze 정상', () => {
    const r = parseAiOutput('analyze', {
      outcome: 'completed',
      summary: '요약',
      data: { causeSummary: 'a', impactScope: 'b', specVerdict: 'no_change', verdictReason: 'c' },
    });
    expect(r.ok).toBe(true);
  });

  it('필드 누락: 오류 경로를 data.x 형식으로 돌려준다', () => {
    const r = parseAiOutput('analyze', {
      outcome: 'completed',
      summary: '요약',
      data: { causeSummary: 'a', impactScope: '', specVerdict: 'maybe' },
    });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      const paths = r.errors.map((e) => e.path);
      expect(paths).toContain('data.impactScope');
      expect(paths).toContain('data.specVerdict');
      expect(paths).toContain('data.verdictReason');
    }
  });

  it('summary 범위 밖(빈 값·4000자 초과)을 거부한다', () => {
    expect(parseAiOutput('claude_init', { outcome: 'completed', summary: '', data: {} }).ok).toBe(
      false,
    );
    expect(
      parseAiOutput('claude_init', { outcome: 'completed', summary: 'a'.repeat(4001), data: {} })
        .ok,
    ).toBe(false);
    expect(
      parseAiOutput('claude_init', { outcome: 'completed', summary: 'a'.repeat(4000), data: {} })
        .ok,
    ).toBe(true);
  });

  it('completed인데 data가 없으면 거부, claude_init의 data는 빈 객체만', () => {
    expect(parseAiOutput('implement', { outcome: 'completed', summary: 's' }).ok).toBe(false);
    expect(
      parseAiOutput('claude_init', { outcome: 'completed', summary: 's', data: { x: 1 } }).ok,
    ).toBe(false);
  });

  it('needs_decision: 선택지 1개 이상, 번호 중복 없음, decision 필수', () => {
    const decision = {
      stage: 'SHOP-13',
      summary: '충돌',
      options: [
        { no: 1, text: '가', recommended: true },
        { no: 2, text: '나', recommended: false },
      ],
    };
    expect(
      parseAiOutput('implement', { outcome: 'needs_decision', summary: 's', decision }).ok,
    ).toBe(true);
    expect(parseAiOutput('implement', { outcome: 'needs_decision', summary: 's' }).ok).toBe(false);
    expect(
      parseAiOutput('implement', {
        outcome: 'needs_decision',
        summary: 's',
        decision: { ...decision, options: [] },
      }).ok,
    ).toBe(false);
    const dup = parseAiOutput('implement', {
      outcome: 'needs_decision',
      summary: 's',
      decision: {
        ...decision,
        options: [decision.options[0], { no: 1, text: '다', recommended: false }],
      },
    });
    expect(dup.ok).toBe(false);
  });

  it('suggestedTickets는 최대 5개', () => {
    const t = { title: 't', description: '' };
    const base = { outcome: 'completed', summary: 's', data: { specImpact } };
    expect(parseAiOutput('implement', { ...base, suggestedTickets: Array(5).fill(t) }).ok).toBe(
      true,
    );
    expect(parseAiOutput('implement', { ...base, suggestedTickets: Array(6).fill(t) }).ok).toBe(
      false,
    );
  });

  it('오류는 최대 20개만 전달한다', () => {
    const r = parseAiOutput('spec_doc', {
      outcome: 'completed',
      summary: 's',
      data: {
        path: '',
        checks: Array(30).fill({ criterion: '', passed: 'x', note: 1 }),
        specImpact: {},
      },
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors).toHaveLength(20);
  });
});

describe('guide·spec_plan', () => {
  it('guide: not_needed는 reason 필수', () => {
    const mk = (data: unknown) =>
      parseAiOutput('guide', { outcome: 'completed', summary: 's', data }).ok;
    expect(mk({ guideUpdate: 'updated' })).toBe(true);
    expect(mk({ guideUpdate: 'not_needed' })).toBe(false);
    expect(mk({ guideUpdate: 'not_needed', reason: '변경 없음' })).toBe(true);
  });

  it('spec 경로 규칙', () => {
    expect(validateSpecDocPath('spec/a/b.md')).toBeNull();
    expect(validateSpecDocPath('/etc/x.md')).not.toBeNull();
    expect(validateSpecDocPath('spec/../x.md')).not.toBeNull();
    expect(validateSpecDocPath('docs/a.md')).not.toBeNull();
    expect(validateSpecDocPath('spec/a.txt')).not.toBeNull();
    expect(validateSpecDocPath('spec/README.md')).not.toBeNull();
    expect(validateSpecDocPath('spec/./README.md')).not.toBeNull();
  });

  it('spec_plan: 경로·순번 중복 거부', () => {
    const doc = (seq: number, path: string) => ({
      seq,
      title: 't',
      path,
      action: 'create',
      purpose: 'p',
      contents: ['c'],
      dependsOn: [],
      criteria: ['k'],
    });
    const mk = (documents: unknown[]) =>
      parseAiOutput('spec_plan', { outcome: 'completed', summary: 's', data: { documents } }).ok;
    expect(mk([doc(1, 'spec/a.md'), doc(2, 'spec/b.md')])).toBe(true);
    expect(mk([doc(1, 'spec/a.md'), doc(2, 'spec/a.md')])).toBe(false);
    expect(mk([doc(1, 'spec/a.md'), doc(1, 'spec/b.md')])).toBe(false);
    expect(mk([doc(1, '../a.md')])).toBe(false);
    expect(mk([])).toBe(false);
  });
});

describe('impl_plan', () => {
  const item = (seq: number, extra: Record<string, unknown> = {}) => ({
    seq,
    title: `항목 ${seq}`,
    detail: 'd',
    dependsOn: [],
    ...extra,
  });
  const parse = (items: unknown[]) => ImplPlanDataSchema.safeParse({ items });

  it('정상, 제목 80자 초과·" — "·순환·없는 순번·자기 의존 거부', () => {
    expect(parse([item(1), item(2, { dependsOn: [1] })]).success).toBe(true);
    expect(parse([item(1, { title: 'a'.repeat(81) })]).success).toBe(false);
    expect(parse([item(1, { title: '가 — 나' })]).success).toBe(false);
    expect(parse([item(1, { dependsOn: [2] }), item(2, { dependsOn: [1] })]).success).toBe(false);
    expect(parse([item(1, { dependsOn: [9] })]).success).toBe(false);
    expect(parse([item(1, { dependsOn: [1] })]).success).toBe(false);
    expect(parse([]).success).toBe(false);
    expect(parse(Array.from({ length: 101 }, (_, i) => item(i + 1))).success).toBe(false);
  });

  it('dependsOn 필수(없으면 거부)', () => {
    expect(parse([{ seq: 1, title: 't', detail: 'd' }]).success).toBe(false);
  });

  it('순환 경로를 찾는다', () => {
    expect(findDependencyCycle([{ seq: 1, dependsOn: [] }])).toBeNull();
    const c = findDependencyCycle([
      { seq: 1, dependsOn: [3] },
      { seq: 2, dependsOn: [1] },
      { seq: 3, dependsOn: [2] },
    ]);
    expect(c).not.toBeNull();
  });

  it('role·changeFiles 정규화: 잘못된 값은 계획 실패 없이 대체', () => {
    const parsed = ImplPlanDataSchema.parse({
      items: [
        item(1, { role: 'impl_database', changeFiles: ['lib/db/'] }),
        item(2, { role: 'devops', changeFiles: ['lib/*.dart'] }),
        item(3, { role: 'architect', changeFiles: [] }),
        item(4, { changeFiles: ['../x'] }),
        item(5, { role: 'tech_writer', changeFiles: ['/abs'] }),
        item(6, { role: 'impl_general', changeFiles: Array(51).fill('a') }),
        item(7, { role: 'reviewer_tester', changeFiles: 'not-array' }),
      ],
    });
    const { items, unassignedRoleCount } = normalizeImplPlan(parsed);
    expect(items.map((i) => i.persona)).toEqual([
      'impl_database',
      'impl_general',
      'impl_general',
      'impl_general',
      'tech_writer',
      'impl_general',
      'reviewer_tester',
    ]);
    expect(items.map((i) => i.changeFiles)).toEqual([
      ['lib/db/'],
      null,
      null,
      null,
      null,
      null,
      null,
    ]);
    expect(unassignedRoleCount).toBe(3);
  });
});

describe('JSON Schema', () => {
  it('claude CLI가 거부하는 $schema 키를 넣지 않는다', () => {
    expect(aiOutputJsonSchema()).not.toHaveProperty('$schema');
  });

  it('공통 구조에서 JSON Schema를 만든다', () => {
    const schema = aiOutputJsonSchema() as {
      type?: string;
      properties?: Record<string, unknown>;
      required?: string[];
    };
    expect(schema.type).toBe('object');
    expect(Object.keys(schema.properties ?? {})).toEqual(
      expect.arrayContaining(['outcome', 'summary', 'data', 'decision']),
    );
    expect(schema.required).toEqual(expect.arrayContaining(['outcome', 'summary']));
  });
});
