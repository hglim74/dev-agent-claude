import { describe, expect, it } from 'vitest';
import {
  APC_LINE_LIMIT,
  isApprovalSpecPath,
  judgeSpecApproval,
  parseNameStatus,
  summarizeDiffText,
  type SpecDiffFacts,
} from './approval-judge.js';

const facts = (over: Partial<SpecDiffFacts> = {}): SpecDiffFacts => ({
  files: [{ path: 'spec/a.md', change: 'modified' }],
  changedLines: 2,
  addedReqIds: [],
  removedReqIds: [],
  ...over,
});
const safe = [{ userBehaviorChanged: false, sensitiveChange: false, reason: '표현 정리' }];
const judge = (over: Partial<Parameters<typeof judgeSpecApproval>[0]> = {}) =>
  judgeSpecApproval({ facts: facts(), impacts: safe, autoDecided: false, alwaysApprove: false, ...over });

describe('조건부 승인 판정(05 9.2절) [FR-WF-8]', () => {
  it('spec이 바뀌지 않았으면 승인을 요청하지 않는다', () => {
    const j = judge({ facts: facts({ files: [] }), alwaysApprove: true });
    expect(j).toEqual({ required: false, criteria: [], noSpecChange: true });
  });
  it('오탈자 수준 변경은 승인을 생략한다', () => {
    expect(judge()).toMatchObject({ required: false, criteria: [] });
  });
  it('APC-1: 추가·삭제·이름 변경', () => {
    for (const change of ['added', 'deleted', 'renamed'] as const) {
      expect(judge({ facts: facts({ files: [{ path: 'spec/b.md', change }] }) }).criteria).toEqual(['APC-1']);
    }
  });
  it('APC-2: 30줄 이하는 해당 없음, 초과는 해당', () => {
    expect(judge({ facts: facts({ changedLines: APC_LINE_LIMIT }) }).required).toBe(false);
    expect(judge({ facts: facts({ changedLines: APC_LINE_LIMIT + 1 }) }).criteria).toEqual(['APC-2']);
  });
  it('APC-3: 요구사항 ID 추가·삭제', () => {
    expect(judge({ facts: facts({ addedReqIds: ['FR-X-1'] }) }).criteria).toEqual(['APC-3']);
    expect(judge({ facts: facts({ removedReqIds: ['FR-X-1'] }) }).criteria).toEqual(['APC-3']);
  });
  it('APC-4·5: AI 판정', () => {
    expect(judge({ impacts: [{ userBehaviorChanged: true, sensitiveChange: false, reason: 'r' }] }).criteria).toEqual(['APC-4']);
    expect(judge({ impacts: [{ userBehaviorChanged: false, sensitiveChange: true, reason: 'r' }] }).criteria).toEqual(['APC-5']);
  });
  it('AI 판정이 없거나 형식이 틀리면 해당으로 본다', () => {
    expect(judge({ impacts: [] }).criteria).toEqual(['APC-4', 'APC-5']);
    expect(judge({ impacts: [{ foo: 1 }] }).criteria).toEqual(['APC-4', 'APC-5']);
  });
  it('서버 판정이 해당이면 AI가 불필요라 해도 요청한다', () => {
    expect(judge({ facts: facts({ changedLines: 99 }), impacts: safe }).required).toBe(true);
  });
  it('APC-6·7: auto 결정, 항상 승인 옵션', () => {
    expect(judge({ autoDecided: true }).criteria).toEqual(['APC-6']);
    expect(judge({ alwaysApprove: true }).criteria).toEqual(['APC-7']);
  });
  it('여러 기준은 번호순으로 모두 나온다', () => {
    const j = judge({
      facts: facts({ files: [{ path: 'spec/n.md', change: 'added' }], changedLines: 40 }),
      alwaysApprove: true,
    });
    expect(j.criteria).toEqual(['APC-1', 'APC-2', 'APC-7']);
  });
});

describe('승인 판정 입력 계산', () => {
  it('README와 .md가 아닌 파일은 대상이 아니다', () => {
    expect(isApprovalSpecPath('spec/README.md')).toBe(false);
    expect(isApprovalSpecPath('spec/a.png')).toBe(false);
    expect(isApprovalSpecPath('src/a.md')).toBe(false);
    expect(isApprovalSpecPath('spec/requirements/a.md')).toBe(true);
  });
  it('name-status를 문서 변경으로 바꾼다(README 제외, 이름 변경 포함)', () => {
    const out = ['M', 'spec/a.md', 'A', 'spec/b.md', 'D', 'spec/README.md', 'R100', 'spec/o.md', 'spec/n.md', ''].join('\0');
    expect(parseNameStatus(out)).toEqual([
      { path: 'spec/a.md', change: 'modified' },
      { path: 'spec/b.md', change: 'added' },
      { path: 'spec/n.md', change: 'renamed', oldPath: 'spec/o.md' },
    ]);
  });
  it('diff 본문에서 줄 수와 요구사항 ID 증감을 센다', () => {
    const d = [
      '--- a/spec/a.md',
      '+++ b/spec/a.md',
      '@@ -1 +1 @@',
      '-FR-AA-1 로그인 5회',
      '+FR-AA-1 로그인 3회',
      '+FR-AA-2 새 요구',
      '-NFR-BB-1 옛 요구',
    ].join('\n');
    expect(summarizeDiffText(d)).toEqual({
      changedLines: 4,
      addedReqIds: ['FR-AA-2'],
      removedReqIds: ['NFR-BB-1'],
    });
  });
});
