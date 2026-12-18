import { describe, expect, it } from 'vitest';
import { IMPL_PLAN_EXTRA } from '../prompts/templates.js';
import { orderPlanItems } from './subtask.js';

const item = (seq: number, dependsOn: number[] = []) => ({ seq, dependsOn });

describe('orderPlanItems (계획 순서 위상 정렬)', () => {
  it('이미 순서가 맞으면 seq 순을 유지한다', () => {
    expect(orderPlanItems([item(1), item(2, [1]), item(3, [2])]).map((i) => i.seq)).toEqual([
      1, 2, 3,
    ]);
  });
  it('선행 관계가 없으면 seq 오름차순이다', () => {
    expect(orderPlanItems([item(3), item(1), item(2)]).map((i) => i.seq)).toEqual([1, 2, 3]);
  });
  it('seq 1이 seq 3에 의존하면 3이 먼저 온다', () => {
    expect(orderPlanItems([item(1, [3]), item(2), item(3)]).map((i) => i.seq)).toEqual([2, 3, 1]);
  });
  it('없는 선행 순번과 자기 참조는 무시한다', () => {
    expect(orderPlanItems([item(1, [9, 1]), item(2)]).map((i) => i.seq)).toEqual([1, 2]);
  });
  it('순환이 남아도 멈추지 않고 모든 항목을 돌려준다', () => {
    expect(orderPlanItems([item(1, [2]), item(2, [1])]).map((i) => i.seq)).toEqual([1, 2]);
  });
});

describe('impl_plan 프롬프트', () => {
  it('순차 실행 안내와 dependsOn 지정 안내를 담는다', () => {
    expect(IMPL_PLAN_EXTRA).toContain('계획 순서대로 하나씩 같은 메인 브랜치에서 실행');
    expect(IMPL_PLAN_EXTRA).toContain('뒤에 두고 dependsOn');
    expect(IMPL_PLAN_EXTRA).toContain('changeFiles');
  });
});
