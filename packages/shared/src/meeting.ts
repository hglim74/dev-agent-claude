import { z } from 'zod';
import { PRIORITIES } from './status.js';

// 23 미팅룸·08 13절·18 11절: 회의 역할·상수·AI 출력 계약.
// 미팅 run은 `jobs.kind`가 아니므로 `JOB_KINDS`·`PERSONA_IDS`와 분리해 둔다(18 11.4절).

/** AI 회의 역할(호출 고정 순서 planner → dev → qa, 23 4.1절). */
export const MEETING_ROLES = ['planner', 'dev', 'qa'] as const;
export type MeetingRole = (typeof MEETING_ROLES)[number];

/** 회의 페르소나 식별자(18 11.1절). 작업 run용 `PERSONA_IDS` 12개와 별도다. */
export const MEETING_PERSONA_IDS = ['meeting_dev', 'meeting_planner', 'meeting_qa'] as const;
export type MeetingPersona = (typeof MEETING_PERSONA_IDS)[number];

export const MEETING_PERSONAS: Record<MeetingRole, { id: MeetingPersona; label: string }> = {
  dev: { id: 'meeting_dev', label: '개발' },
  planner: { id: 'meeting_planner', label: '기획' },
  qa: { id: 'meeting_qa', label: '품질' },
};

export function meetingRoleLabel(role: MeetingRole): string {
  return MEETING_PERSONAS[role].label;
}

export function isMeetingRole(value: unknown): value is MeetingRole {
  return typeof value === 'string' && (MEETING_ROLES as readonly string[]).includes(value);
}

/** 발언자(`meeting_messages.speaker`, 07). 메시지 역할이다. */
export const MEETING_MESSAGE_ROLES = ['admin', ...MEETING_ROLES, 'system'] as const;
export type MeetingMessageRole = (typeof MEETING_MESSAGE_ROLES)[number];

export const MEETING_MESSAGE_STATUSES = [
  'pending',
  'streaming',
  'done',
  'partial',
  'failed',
] as const;
export type MeetingMessageStatus = (typeof MEETING_MESSAGE_STATUSES)[number];

export const MEETING_STOP_REASONS = [
  'error',
  'timeout',
  'canceled',
  'interrupted',
  'resource',
  'environment',
] as const;
export type MeetingStopReason = (typeof MEETING_STOP_REASONS)[number];

export const MEETING_ROOM_STATUSES = ['open', 'closed'] as const;
export type MeetingRoomStatus = (typeof MEETING_ROOM_STATUSES)[number];

/** action item 상태(07·23 8.2절). 작업 설명의 proposed/approved/rejected/ticket_created에 대응. */
export const ACTION_ITEM_STATES = ['candidate', 'linked', 'dismissed'] as const;
export type ActionItemState = (typeof ACTION_ITEM_STATES)[number];

/** 미팅 run 종류(08 13.1절). jobs.kind가 아니다. */
export const MEETING_RUN_KINDS = ['meeting_reply', 'meeting_summarize'] as const;
export type MeetingRunKind = (typeof MEETING_RUN_KINDS)[number];
/** 역할 응답 run 종류(작업 설명의 job kind `meeting_reply`). */
export const MEETING_REPLY_KIND = 'meeting_reply' as const;

export const MEETING_RUN_PURPOSES = ['reply', 'summary'] as const;

/** 미팅에서 만든 티켓의 생성 주체 표시값. 저장 `origin`은 `admin`이고 출처는 `meeting` 필드로 구분한다(04). */
export const MEETING_TICKET_ORIGIN = 'meeting' as const;

/** 미팅 action item으로 만들 수 있는 티켓 유형(release 제외, 23 7.2절). */
export const MEETING_ITEM_TICKET_TYPES = ['new_dev', 'enhancement', 'issue'] as const;
export type MeetingItemTicketType = (typeof MEETING_ITEM_TICKET_TYPES)[number];

/** 상한 초기 기본값(23 3·4·6절, 08 13절). */
export const MEETING_LIMITS = {
  openRooms: 10,
  totalRooms: 100,
  messagesPerRoom: 500,
  pendingAdminMessages: 3,
  retryPerRole: 3,
  titleMax: 60,
  agendaMax: 2000,
  bodyMax: 4000,
  replyMax: 3000,
  itemTitleMax: 120,
  itemDescriptionMax: 50000,
  itemsPerApprove: 10,
  actionItemsPerSummary: 10,
  summaryVersions: 20,
} as const;

// ---- AI 출력(08 13.2절) ----

/** `meeting_reply` 출력: `{reply}`. 서버가 비밀값을 가리고 3,000자로 자른다. */
export const MeetingReplyOutputSchema = z.object({ reply: z.string() });
export type MeetingReplyOutput = z.infer<typeof MeetingReplyOutputSchema>;

const evidenceSchema = z.array(z.number().int().min(1));

export const MeetingSummaryOutputSchema = z.object({
  decisions: z.array(z.object({ text: z.string(), evidence: evidenceSchema })),
  openIssues: z.array(
    z.object({
      text: z.string(),
      roles: z.array(z.enum(MEETING_ROLES)),
      evidence: evidenceSchema,
    }),
  ),
  actionItems: z.array(
    z.object({
      title: z.string(),
      description: z.string(),
      suggestedType: z.enum(MEETING_ITEM_TICKET_TYPES).nullable(),
      suggestedPriority: z.enum(PRIORITIES),
      evidence: evidenceSchema,
    }),
  ),
});
export type MeetingSummaryOutput = z.infer<typeof MeetingSummaryOutputSchema>;

// ---- 응답 타입(12 미팅 API) ----

export interface MeetingRoom {
  id: string;
  projectId: string;
  key: string;
  title: string;
  agenda: string;
  status: MeetingRoomStatus;
  draining: boolean;
  lastSeq: number;
  createdAt: string;
  updatedAt: string;
}

export interface MeetingMessage {
  id: string;
  roomId: string;
  seq: number;
  speaker: MeetingMessageRole;
  status: MeetingMessageStatus;
  body: string;
  mentions: MeetingRole[];
  triggerMessageId: string | null;
  attemptNo: number;
  stopReason: MeetingStopReason | null;
  waitReason: string | null;
  truncated: boolean;
  contextTrimmed: boolean;
  createdAt: string;
}

export interface MeetingActionItem {
  id: string;
  roomId: string;
  summaryId: string;
  title: string;
  description: string;
  suggestedType: MeetingItemTicketType | null;
  suggestedPriority: (typeof PRIORITIES)[number];
  state: ActionItemState;
  ticketId: string | null;
  ticketKey: string | null;
  lastError: string | null;
}

export interface MeetingSummary {
  id: string;
  roomId: string;
  version: number;
  coveredSeq: number;
  stale: boolean;
  decisions: MeetingSummaryOutput['decisions'];
  openIssues: MeetingSummaryOutput['openIssues'];
  actionItems: MeetingActionItem[];
  createdAt: string;
}

export interface SendMeetingMessageResponse {
  message: MeetingMessage;
  replies: MeetingMessage[];
  queued: boolean;
}

export const ITEM_RESULT_KINDS = [
  'created',
  'already_linked',
  'needs_confirmation',
  'invalid',
  'not_candidate',
  'failed',
] as const;
export type ItemResultKind = (typeof ITEM_RESULT_KINDS)[number];

export interface ItemResult {
  itemId: string;
  result: ItemResultKind;
  item: MeetingActionItem;
  ticket: { id: string; key: string } | null;
  errors: { path: string; message: string }[];
  duplicateOf: { id: string; key: string } | null;
  error: { code: string; message: string } | null;
}

export interface ApproveItemsResponse {
  results: ItemResult[];
  createdCount: number;
  skippedCount: number;
  failedCount: number;
}

/** 티켓 상세의 "미팅 출처"(04 2.7절): 미팅 키·정리본 버전·항목 번호와 링크 대상 ID */
export interface TicketMeetingSource {
  meetingId: string;
  meetingKey: string;
  summaryVersion: number;
  itemNo: number;
  itemId: string;
}
