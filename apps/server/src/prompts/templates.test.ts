import { describe, expect, it } from 'vitest';
import { KIND_BODIES } from './templates.js';

// 작업 본문이 AI 출력 스키마(ai-output.ts)의 data 필드명을 모두 안내하는지 확인한다.
describe('KIND_BODIES data 필드 안내', () => {
  it('impl_plan 본문이 항목 필드명을 모두 포함한다', () => {
    for (const f of ['items', 'seq', 'title', 'detail', 'dependsOn', 'role', 'changeFiles']) {
      expect(KIND_BODIES.impl_plan).toContain(f);
    }
    expect(KIND_BODIES.impl_plan).toContain('80자');
  });

  it('implement 본문이 data 필드명을 포함한다', () => {
    for (const f of ['data', 'noChangeReason', 'specImpact', 'summary']) {
      expect(KIND_BODIES.implement).toContain(f);
    }
  });
});
