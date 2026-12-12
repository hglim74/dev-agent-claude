import { z } from 'zod';
import { PERSONA_IDS } from '../personas.js';
import {
  APPLY_STATES,
  BLOCKED_BY_VALUES,
  GRADES,
  HOLD_REASONS,
  ORIGINS,
  PRIORITIES,
  RESOLUTIONS,
  TICKET_STATUSES,
  WAITING_FOR_VALUES,
} from '../status.js';
import { TICKET_LIMITS, TICKET_TYPES } from '../ticket-types.js';

// 12 2절: 주요 스키마. 시각은 epoch 밀리초, 비율은 0~1 소수.

export const TicketTypeSchema = z.enum(TICKET_TYPES);
export const TicketStatusSchema = z.enum(TICKET_STATUSES);
export const WaitingForSchema = z.enum(WAITING_FOR_VALUES);
export const HoldReasonSchema = z.enum(HOLD_REASONS);
export const PrioritySchema = z.enum(PRIORITIES);
export const OriginSchema = z.enum(ORIGINS);
export const PersonaSchema = z.enum(PERSONA_IDS);
export const GradeSchema = z.enum(GRADES);
export const ApplyStateSchema = z.enum(APPLY_STATES);
export const BlockedBySchema = z.enum(BLOCKED_BY_VALUES);
export const ResolutionSchema = z.enum(RESOLUTIONS);

const epochMs = z.number().int().min(0);

export const TicketSummarySchema = z.object({
  id: z.string().min(1),
  projectId: z.string().min(1),
  number: z.number().int().min(1),
  key: z.string().regex(/^[A-Z][A-Z0-9]{1,9}-\d+$/),
  type: TicketTypeSchema,
  title: z.string().min(1).max(TICKET_LIMITS.titleMax),
  status: TicketStatusSchema,
  waitingFor: WaitingForSchema,
  holdReason: HoldReasonSchema.nullable(),
  waitingSinceAt: epochMs.nullable(),
  priority: PrioritySchema,
  labels: z.array(z.string().min(1).max(TICKET_LIMITS.labelMax)).max(TICKET_LIMITS.labelsMax),
  parentId: z.string().nullable(),
  planOrder: z.number().int().min(1).nullable(),
  running: z.boolean(),
  progress: z.object({ done: z.number().int().min(0), total: z.number().int().min(0) }).nullable(),
  origin: OriginSchema,
  persona: PersonaSchema.nullable(),
  activePersona: PersonaSchema.nullable(),
  grade: GradeSchema.nullable(),
  applyState: ApplyStateSchema.nullable(),
  blockedBy: BlockedBySchema.nullable(),
  createdAt: epochMs,
  updatedAt: epochMs,
  completedAt: epochMs.nullable(),
  etag: z.string().min(1),
});
export type TicketSummary = z.infer<typeof TicketSummarySchema>;

export const TicketRefSchema = z.object({
  id: z.string().min(1),
  key: z.string().min(1),
  title: z.string(),
  status: TicketStatusSchema,
});
export type TicketRef = z.infer<typeof TicketRefSchema>;

/** 티켓 생성 요청(`POST /projects/{project}/tickets`)의 공통 입력(04 2.2절). */
export const CreateTicketRequestSchema = z.object({
  type: z.enum(['new_dev', 'issue', 'enhancement', 'release']),
  title: z.string().min(1).max(TICKET_LIMITS.titleMax),
  description: z.string().max(TICKET_LIMITS.descriptionMax).default(''),
  priority: PrioritySchema.default('medium'),
  labels: z
    .array(z.string().min(1).max(TICKET_LIMITS.labelMax))
    .max(TICKET_LIMITS.labelsMax)
    .default([]),
  dependsOn: z.array(z.string().min(1)).max(TICKET_LIMITS.dependsOnMax).default([]),
  relates: z.array(z.string().min(1)).max(TICKET_LIMITS.dependsOnMax).default([]),
  stopAfterPlan: z.boolean().default(false),
  alwaysApproveSpec: z.boolean().default(false),
  /** 티켓 계층 설정 재정의(03 7.2절). 키·값 검증은 설정 계층(Step 8)이 한다. */
  settings: z.record(z.string(), z.unknown()).optional(),
});
export type CreateTicketRequest = z.infer<typeof CreateTicketRequestSchema>;

export const CommentAuthorSchema = z.enum(['admin', 'ai', 'system']);
export const COMMENT_KINDS = [
  'note',
  'progress',
  'question',
  'answer',
  'approval_request',
  'approval',
  'rejection',
  'error',
] as const;
export const CommentKindSchema = z.enum(COMMENT_KINDS);

export const AttachmentSchema = z.object({
  id: z.string().min(1),
  ticketId: z.string().min(1),
  commentId: z.string().nullable(),
  fileName: z.string().min(1),
  mimeType: z.string().min(1),
  sizeBytes: z.number().int().min(0),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  deletedAt: epochMs.nullable(),
  createdAt: epochMs,
});

export const CommentSchema = z.object({
  id: z.string().min(1),
  ticketId: z.string().min(1),
  author: CommentAuthorSchema,
  kind: CommentKindSchema,
  body: z.string().max(TICKET_LIMITS.commentMax),
  source: z.enum(['web', 'server']),
  userId: z.string().nullable(),
  runId: z.string().nullable(),
  persona: PersonaSchema.nullable(),
  meta: z.record(z.string(), z.unknown()).nullable(),
  editedAt: epochMs.nullable(),
  deletedAt: epochMs.nullable(),
  createdAt: epochMs,
  attachments: z.array(AttachmentSchema),
  decisionRequestId: z.string().nullable(),
  approvalId: z.string().nullable(),
  etag: z.string().min(1),
});
export type Comment = z.infer<typeof CommentSchema>;

/** 코멘트 작성 요청: 본문 1~20,000자. */
export const CreateCommentRequestSchema = z.object({
  body: z.string().min(1).max(TICKET_LIMITS.commentMax),
});

export const DecisionOptionSchema = z.object({
  no: z.number().int().min(1),
  text: z.string().min(1),
  recommended: z.boolean(),
});

export const DecisionRequestSchema = z.object({
  id: z.string().min(1),
  ticketId: z.string().min(1),
  questionCommentId: z.string().min(1),
  answerCommentId: z.string().nullable(),
  runId: z.string().nullable(),
  mode: z.enum(['ask', 'pause']),
  stage: z.string(),
  summary: z.string(),
  options: z.array(DecisionOptionSchema).min(1),
  state: z.enum(['open', 'answered', 'expired']),
  selectedOption: z.number().int().min(1).nullable(),
  answeredAt: epochMs.nullable(),
  createdAt: epochMs,
});
export type DecisionRequest = z.infer<typeof DecisionRequestSchema>;

/** 동시 수정 제어용 상태 확인(12 1.5절). */
export const ExpectedStateSchema = z.object({
  status: TicketStatusSchema,
  waitingFor: WaitingForSchema,
  holdReason: HoldReasonSchema.nullable(),
});
