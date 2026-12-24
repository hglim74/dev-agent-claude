import { describe, expect, it } from 'vitest';
import {
  ACTION_ITEM_STATES,
  ApproveMeetingItemsRequestSchema,
  CreateMeetingRequestSchema,
  JOB_KINDS,
  MEETING_MESSAGE_ROLES,
  MEETING_PERSONA_IDS,
  MEETING_PERSONAS,
  MEETING_ROLES,
  MeetingMessagesQuerySchema,
  MeetingReplyOutputSchema,
  MeetingSummaryOutputSchema,
  ORIGINS,
  PERSONA_IDS,
  SendMeetingMessageRequestSchema,
  validateMeetingItemInput,
} from './index.js';

describe('회의 상수', () => {
  it('기존 페르소나·job kind·origin은 바뀌지 않는다', () => {
    expect(PERSONA_IDS).toHaveLength(12);
    for (const id of MEETING_PERSONA_IDS) expect(PERSONA_IDS).not.toContain(id);
    expect(JOB_KINDS).not.toContain('meeting_reply');
    expect(ORIGINS).toEqual(['admin', 'plan', 'system']);
  });
  it('역할·상태', () => {
    expect(MEETING_ROLES).toEqual(['planner', 'dev', 'qa']);
    expect(MEETING_MESSAGE_ROLES).toContain('system');
    expect(MEETING_PERSONAS.qa.id).toBe('meeting_qa');
    expect(ACTION_ITEM_STATES).toEqual(['candidate', 'linked', 'dismissed']);
  });
});

describe('회의 요청 스키마', () => {
  it('발언은 공백 제거 후 1~4,000자', () => {
    expect(SendMeetingMessageRequestSchema.safeParse({ body: '  hi ' }).data).toEqual({
      body: 'hi',
    });
    expect(SendMeetingMessageRequestSchema.safeParse({ body: '   ' }).success).toBe(false);
    expect(SendMeetingMessageRequestSchema.safeParse({ body: 'a'.repeat(4001) }).success).toBe(
      false,
    );
    expect(SendMeetingMessageRequestSchema.safeParse({ body: 'a'.repeat(4000) }).success).toBe(
      true,
    );
  });
  it('방 생성: 제목은 선택·null 허용, 61자 거부', () => {
    expect(CreateMeetingRequestSchema.safeParse({}).success).toBe(true);
    expect(CreateMeetingRequestSchema.safeParse({ title: null }).success).toBe(true);
    expect(CreateMeetingRequestSchema.safeParse({ title: 'a'.repeat(61) }).success).toBe(false);
    expect(CreateMeetingRequestSchema.safeParse({ agenda: 'a'.repeat(2001) }).success).toBe(false);
  });
  it('afterSeq는 asc에서만', () => {
    expect(MeetingMessagesQuerySchema.safeParse({ afterSeq: '3' }).success).toBe(false);
    expect(
      MeetingMessagesQuerySchema.safeParse({ order: 'asc', afterSeq: '3' }).data?.afterSeq,
    ).toBe(3);
  });
  it('승인 요청은 1~10개', () => {
    expect(ApproveMeetingItemsRequestSchema.safeParse({ items: [] }).success).toBe(false);
    const ten = Array.from({ length: 10 }, (_, i) => ({ itemId: `i${i}` }));
    expect(ApproveMeetingItemsRequestSchema.safeParse({ items: ten }).success).toBe(true);
    expect(
      ApproveMeetingItemsRequestSchema.safeParse({ items: [...ten, { itemId: 'x' }] }).success,
    ).toBe(false);
  });
  it('항목 값 검증: release 유형·긴 제목은 항목 오류', () => {
    expect(validateMeetingItemInput({ itemId: 'a', type: 'release' })[0]?.path).toBe('type');
    expect(validateMeetingItemInput({ itemId: 'a', title: 'x'.repeat(121) })[0]?.path).toBe(
      'title',
    );
    expect(validateMeetingItemInput({ itemId: 'a', title: 'ok', type: 'issue' })).toEqual([]);
  });
});

describe('회의 AI 출력', () => {
  it('reply', () => {
    expect(MeetingReplyOutputSchema.safeParse({ reply: '의견' }).success).toBe(true);
    expect(MeetingReplyOutputSchema.safeParse({}).success).toBe(false);
  });
  it('정리본', () => {
    const ok = {
      decisions: [{ text: 'a', evidence: [3] }],
      openIssues: [{ text: 'b', roles: ['qa'], evidence: [7] }],
      actionItems: [
        {
          title: 't',
          description: 'd',
          suggestedType: null,
          suggestedPriority: 'high',
          evidence: [4],
        },
      ],
    };
    expect(MeetingSummaryOutputSchema.safeParse(ok).success).toBe(true);
    expect(MeetingSummaryOutputSchema.safeParse({ ...ok, actionItems: undefined }).success).toBe(
      false,
    );
    const bad = { ...ok, openIssues: [{ text: 'b', roles: ['boss'], evidence: [] }] };
    expect(MeetingSummaryOutputSchema.safeParse(bad).success).toBe(false);
  });
});
