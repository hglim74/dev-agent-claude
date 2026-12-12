import { describe, expect, it } from 'vitest';
import { buildCommitMessage, fitSubject, SUBJECT_MAX, subjectOf } from './commit-message.js';

describe('commit 메시지 (09 3.2절·06 7.1절)', () => {
  it('구현 commit은 feat/fix(app) 제목과 Ticket·Run trailer를 가진다', () => {
    expect(
      buildCommitMessage({
        kind: 'implement_feat',
        summary: '로그인 화면',
        ticketKey: 'SHOP-13',
        runId: 'R1',
      }),
    ).toBe('feat(app): 로그인 화면 [SHOP-13]\n\nTicket: SHOP-13\nRun: R1\n');
    expect(
      buildCommitMessage({
        kind: 'implement_fix',
        summary: '오류 수정',
        ticketKey: 'SHOP-13',
        runId: 'R1',
      }),
    ).toMatch(/^fix\(app\): 오류 수정 \[SHOP-13\]\n/);
  });

  it('버전 반영·머지·되돌리기 형식', () => {
    expect(
      buildCommitMessage({ kind: 'release_version', summary: '버전 1.2.0', ticketKey: 'SHOP-30' }),
    ).toBe('chore(release): 버전 1.2.0 [SHOP-30]\n\nTicket: SHOP-30\n');
    expect(
      buildCommitMessage({ kind: 'merge_sub', summary: '결제', ticketKey: 'SHOP-14' }),
    ).toMatch(/^merge: 결제 \[SHOP-14\]\n\nTicket: SHOP-14\n$/);
    expect(buildCommitMessage({ kind: 'merge_parent_into_sub', ticketKey: 'SHOP-14' })).toMatch(
      /^merge: 상위 브랜치 반영 \[SHOP-14\]/,
    );
    expect(buildCommitMessage({ kind: 'merge_default_into_ticket', ticketKey: 'SHOP-15' })).toMatch(
      /^merge: <기본> 반영 \[SHOP-15\]/,
    );
    const rv = buildCommitMessage({
      kind: 'revert',
      summary: '결제',
      ticketKey: 'SHOP-41',
      reverts: 'abc123',
    });
    expect(rv).toMatch(/^revert: 결제 \[SHOP-41\]\n\nTicket: SHOP-41\nReverts: abc123\n$/);
    expect(() => buildCommitMessage({ kind: 'revert', summary: 'x', ticketKey: 'A-1' })).toThrow();
  });

  it('spec commit: Spec-Action, 티켓 없는 external은 키·Ticket 생략', () => {
    expect(
      buildCommitMessage({
        kind: 'spec',
        summary: '잠금 횟수 변경',
        ticketKey: 'SHOP-12',
        runId: 'R9',
        specAction: 'write',
      }),
    ).toBe(
      'docs(spec): 잠금 횟수 변경 [SHOP-12]\n\nTicket: SHOP-12\nRun: R9\nSpec-Action: write\n',
    );
    expect(buildCommitMessage({ kind: 'spec', summary: '외부 수정', specAction: 'external' })).toBe(
      'docs(spec): 외부 수정\n\nSpec-Action: external\n',
    );
  });

  it('제목은 72자 이내로 요약만 잘린다(한글은 코드 포인트 단위)', () => {
    const long = '가'.repeat(200);
    const subject = subjectOf(
      buildCommitMessage({ kind: 'implement_feat', summary: long, ticketKey: 'SHOP-13' }),
    );
    expect(Array.from(subject).length).toBeLessThanOrEqual(SUBJECT_MAX);
    expect(subject.startsWith('feat(app): 가')).toBe(true);
    expect(subject.endsWith('… [SHOP-13]')).toBe(true);
    expect(fitSubject('a: ', '짧음', ' [K-1]')).toBe('a: 짧음 [K-1]');
  });

  it('요약의 줄바꿈은 공백 하나로 합치고 빈 요약은 거부한다', () => {
    expect(
      subjectOf(buildCommitMessage({ kind: 'decisions', summary: '가\n나', ticketKey: 'K-1' })),
    ).toBe('docs(decisions): 가 나 [K-1]');
    expect(() =>
      buildCommitMessage({ kind: 'implement_feat', summary: '  ', ticketKey: 'K-1' }),
    ).toThrow();
  });
});
