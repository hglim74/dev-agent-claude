import { describe, expect, it } from 'vitest';
import { FAILURE_COMMENT_MAX, clipFailureSummary, stripAnsi } from './failure-text.js';

const ESC = '\u001b';

describe('clipFailureSummary (실패 코멘트 본문)', () => {
  it('짧은 요약은 그대로 둔다', () => {
    expect(clipFailureSummary('검증 명령 실패(종료 코드 1)')).toBe('검증 명령 실패(종료 코드 1)');
  });

  it('터미널 색 코드를 지운다', () => {
    expect(stripAnsi(`${ESC}[32m✓${ESC}[39m ok ${ESC}[2m(3 tests)${ESC}[22m`)).toBe(
      '✓ ok (3 tests)',
    );
  });

  it('긴 머지 실패 요약은 첫 줄과 로그 끝(실패한 시험)을 남긴다', () => {
    // 운영 사례: vitest 진행 줄이 길게 이어지고 실패 내용은 맨 끝에 있다
    const progress = Array.from(
      { length: 400 },
      (_, i) => `${ESC}[32m✓${ESC}[39m apps/server/src/x${i}.test.ts (3 tests) 12ms`,
    ).join('\n');
    const summary = [
      '머지 실패(verify_failed): 머지 결과의 시험·빌드가 실패했습니다.',
      progress,
      ' FAIL  |unit| apps/server/src/engine/foo.test.ts > 시간 초과',
      'AssertionError: expected 5 to be 4',
    ].join('\n');
    const out = clipFailureSummary(summary);
    expect(out.length).toBeLessThanOrEqual(FAILURE_COMMENT_MAX);
    expect(
      out.startsWith('머지 실패(verify_failed): 머지 결과의 시험·빌드가 실패했습니다.\n'),
    ).toBe(true);
    expect(out).toContain('…(앞부분 생략)');
    expect(out).toContain('FAIL  |unit| apps/server/src/engine/foo.test.ts');
    expect(out.endsWith('AssertionError: expected 5 to be 4')).toBe(true);
    expect(out).not.toContain(ESC);
  });

  it('줄바꿈 없는 긴 요약은 앞에서 자른다', () => {
    expect(clipFailureSummary('가'.repeat(5000), 100)).toBe('가'.repeat(100));
  });
});
