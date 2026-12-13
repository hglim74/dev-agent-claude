import { describe, expect, it } from 'vitest';
import type { SpecPlanDocument } from '@devserver/shared';
import { orderSpecPlan, validateSpecPlanGraph } from './plan.js';

const doc = (seq: number, dependsOn: number[] = []): SpecPlanDocument => ({
  seq,
  title: `문서 ${seq}`,
  path: `spec/d${seq}.md`,
  action: 'create',
  purpose: '목적',
  contents: ['내용'],
  dependsOn,
  criteria: ['기준'],
});

describe('spec 문서 계획 검증(06 5절 계획 검증) [FR-SPEC-6]', () => {
  it('정상 계획은 문제가 없다', () => {
    expect(validateSpecPlanGraph([doc(1), doc(2, [1])])).toEqual([]);
  });
  it('문서 수 상한(50)을 넘으면 거부한다', () => {
    const many = Array.from({ length: 51 }, (_, i) => doc(i + 1));
    expect(validateSpecPlanGraph(many)[0]?.message).toContain('1~50');
    expect(validateSpecPlanGraph([])[0]?.message).toContain('1~50');
  });
  it('자기 참조와 없는 순번 참조를 거부한다', () => {
    expect(validateSpecPlanGraph([doc(1, [1])])[0]?.message).toContain('자기 자신');
    expect(validateSpecPlanGraph([doc(1, [9])])[0]?.message).toContain('없는 순번 9');
  });
  it('의존 순환을 경로와 함께 거부한다', () => {
    const p = validateSpecPlanGraph([doc(1, [3]), doc(2, [1]), doc(3, [2])]);
    expect(p).toHaveLength(1);
    expect(p[0]?.message).toMatch(/순환.*→/);
  });
  it('의존 순서(의존 문서 먼저, 같으면 순번 순)로 정렬한다', () => {
    const ordered = orderSpecPlan([doc(1, [3]), doc(2), doc(3, [2])]);
    expect(ordered.map((d) => d.seq)).toEqual([2, 3, 1]);
    expect(orderSpecPlan([])).toEqual([]);
  });
});
