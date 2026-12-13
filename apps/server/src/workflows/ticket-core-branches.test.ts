import { describe, expect, it } from 'vitest';
import { jobKindFor, mapRejection, stateText } from './ticket-core.js';

// Step 40a: 분기 보완 — 작업 종류 결정·전이 거부 매핑.

describe('jobKindFor', () => {
  const cases: [string, string, string][] = [
    ['analyzing', 'issue', 'analyze'],
    ['spec_writing', 'new_dev', 'spec_plan'],
    ['spec_review', 'new_dev', 'spec_cross_check'],
    ['planning', 'issue', 'impl_plan'],
    ['implementing', 'issue', 'implement'],
    ['documenting', 'new_dev', 'guide'],
    ['versioning', 'release', 'version'],
    ['building', 'release', 'build'],
    ['testing', 'release', 'test'],
    ['merging', 'issue', 'merge'],
    ['merging', 'subtask', 'merge_sub'],
    ['deploying', 'release', 'deploy'],
    ['open', 'setup', 'claude_init'],
    ['open', 'issue', 'analyze'],
    ['open', 'enhancement', 'analyze'],
    ['open', 'release', 'version'],
    ['open', 'subtask', 'implement'],
    ['open', 'new_dev', 'spec_plan'],
  ];
  it.each(cases)('%s/%s → %s', (status, type, kind) => {
    expect(jobKindFor({ status, type } as never)).toBe(kind);
  });
});

describe('mapRejection / stateText', () => {
  it('거부 사유를 오류 코드로 바꾼다', () => {
    const code = (r: unknown) => (mapRejection(r as never) as { code: string }).code;
    expect(code({ code: 'terminal', message: 'm' })).toBe('ticket_closed');
    for (const [guard, want] of [
      ['answer_not_saved', 'answer_required'],
      ['merge_applied', 'merge_applied'],
      ['upload_running', 'deploy_uploading'],
      ['remote_reflected', 'remote_state_unknown'],
      ['other', 'action_not_allowed'],
    ] as const) {
      expect(code({ code: 'guard', guard, message: 'm' })).toBe(want);
    }
    expect(code({ code: 'invalid', message: 'm' })).toBe('action_not_allowed');
  });
  it('stateText는 보류 사유가 없으면 -', () => {
    expect(stateText({ status: 'open', waitingFor: 'none', holdReason: null } as never)).toBe(
      'open/none/-',
    );
    expect(stateText({ status: 'open', waitingFor: 'answer', holdReason: 'paused' } as never)).toBe(
      'open/answer/paused',
    );
  });
});
