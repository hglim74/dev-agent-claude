import { MEETING_PERSONA_IDS } from '@devserver/shared';
import { describe, expect, it } from 'vitest';
import { assembleMeetingReplyPrompt } from './assemble.js';
import {
  loadPersonaInstruction,
  missingMeetingPersonaFiles,
  missingPersonaFiles,
} from './personas.js';

const base = {
  projectName: '쇼핑몰',
  roomKey: 'SHOP-M1',
  roomTitle: '로그인 개선',
  context: '[안건]\n로그인 실패 잠금\n[대화 이력]\n#1 관리자: 잠금 시간은?',
  trigger: { seq: 2, body: '잠금 방식을 정하자' },
};

describe('assembleMeetingReplyPrompt', () => {
  it('세 역할 지시문 파일이 모두 있다', () => {
    expect(missingMeetingPersonaFiles()).toEqual([]);
    expect(missingPersonaFiles()).toEqual([]);
    for (const id of MEETING_PERSONA_IDS) {
      expect(loadPersonaInstruction(id)).toContain('action item');
    }
  });

  it.each(['dev', 'planner', 'qa'] as const)('%s: 지시문·대화 이력·출력 형태를 담는다', (role) => {
    const text = assembleMeetingReplyPrompt({ ...base, role });
    const id = { dev: 'meeting_dev', planner: 'meeting_planner', qa: 'meeting_qa' }[
      role
    ] as (typeof MEETING_PERSONA_IDS)[number];
    expect(text).toContain(loadPersonaInstruction(id));
    expect(text).toContain('#1 관리자: 잠금 시간은?');
    expect(text).toContain('잠금 방식을 정하자');
    expect(text).toContain('{"reply"');
    expect(text).toContain('프로젝트 폴더는 읽기 전용');
    expect(text).not.toContain('[의사결정 지침]');
    expect(text).not.toContain('[앞선 역할 응답]\n');
  });

  it('앞선 응답·추가 지침·생략 표시를 조건부로 넣는다', () => {
    const text = assembleMeetingReplyPrompt({
      ...base,
      role: 'qa',
      trimmed: true,
      projectPersonaInstruction: '결제 도메인 용어를 쓴다',
      priorReplies: [
        { role: 'planner', status: 'done', body: '범위는 로그인만' },
        { role: 'dev', status: 'failed', body: null },
      ],
    });
    expect(text).toContain('[프로젝트 역할 지침]\n결제 도메인 용어를 쓴다');
    expect(text).toContain('(맥락 일부 생략)');
    expect(text).toContain('범위는 로그인만');
    expect(text).toContain('응답 없음');
    expect(text.indexOf('[앞선 역할 응답]')).toBeLessThan(text.indexOf('[출력 지침]'));
  });
});
