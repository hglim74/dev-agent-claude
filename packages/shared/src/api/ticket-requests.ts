import { z } from 'zod';
import { SUBTASK_PERSONAS } from '../personas.js';
import { TICKET_LIMITS } from '../ticket-types.js';
import {
  CommentKindSchema,
  ExpectedStateSchema,
  PersonaSchema,
  PrioritySchema,
  TicketStatusSchema,
  WaitingForSchema,
  HoldReasonSchema,
  OriginSchema,
  GradeSchema,
  ApplyStateSchema,
  TicketTypeSchema,
} from './schemas.js';
import { APPROVAL_KINDS } from '../status.js';

// 12 5~7절: 티켓·코멘트·질문·승인 요청 스키마. 서버 검증과 웹의 타입이 함께 쓴다.

const label = z.string().min(1).max(TICKET_LIMITS.labelMax);
const labels = z.array(label).max(TICKET_LIMITS.labelsMax);
const changeFiles = z.array(z.string().min(1).max(500)).min(1).max(50);

/** 12 5.2절 `PATCH /tickets/{ticket}` (모르는 필드는 `immutable_field`로 구분하려고 strict가 아니라 passthrough) */
export const UpdateTicketRequestSchema = z.object({
  title: z.string().min(1).max(TICKET_LIMITS.titleMax).optional(),
  description: z.string().max(TICKET_LIMITS.descriptionMax).optional(),
  priority: PrioritySchema.optional(),
  labels: labels.optional(),
  stopAfterPlan: z.boolean().optional(),
  alwaysApproveSpec: z.boolean().optional(),
  persona: z.enum(SUBTASK_PERSONAS as [string, ...string[]]).optional(),
  changeFiles: changeFiles.nullable().optional(),
});
export type UpdateTicketRequest = z.infer<typeof UpdateTicketRequestSchema>;

/** 변경할 수 없는 필드 이름(`400 immutable_field`) */
export const IMMUTABLE_TICKET_FIELDS = [
  'type',
  'key',
  'projectId',
  'status',
  'waitingFor',
  'holdReason',
  'origin',
  'parentId',
  'number',
  'id',
  'createdAt',
] as const;

export const RelationRequestSchema = z.object({
  kind: z.enum(['depends_on', 'relates']),
  target: z.string().min(1).max(100),
});

export const AddSubtaskRequestSchema = z.object({
  title: z.string().min(1).max(TICKET_LIMITS.subtaskTitleMax),
  description: z.string().min(1).max(20_000),
  dependsOn: z.array(z.string().min(1)).max(TICKET_LIMITS.dependsOnMax).default([]),
  persona: PersonaSchema.default('impl_general'),
  changeFiles: changeFiles.nullable().optional(),
});

export type AddSubtaskRequest = z.infer<typeof AddSubtaskRequestSchema>;

export const SubtaskOrderRequestSchema = z.object({
  ids: z.array(z.string().min(1)).min(1).max(100),
});

export const TICKET_ACTIONS = [
  'pause',
  'stop',
  'resume',
  'retry',
  'continue',
  'start_implementation',
  'replan',
  'keep_spec',
  'rewrite_spec',
  'complete_no_change',
  'reanalyze',
  'restart_release',
  'complete_without_push',
  'cancel',
] as const;
export type TicketAction = (typeof TICKET_ACTIONS)[number];

export const TicketActionRequestSchema = z.object({
  expected: ExpectedStateSchema,
  comment: z.string().min(1).max(TICKET_LIMITS.commentMax).optional(),
  buildFilesDigest: z.string().min(1).max(200).optional(),
});

export const ANCHOR_QUOTE_MAX = 500;
export const CommentAnchorRequestSchema = z.object({
  path: z.string().min(1).max(1000),
  commitSha: z.string().regex(/^[0-9a-f]{7,64}$/),
  heading: z.string().max(500).nullable().optional(),
  lineStart: z.number().int().min(1).nullable().optional(),
  lineEnd: z.number().int().min(1).nullable().optional(),
  quote: z.string().max(ANCHOR_QUOTE_MAX).nullable().optional(),
});

export const PostCommentRequestSchema = z.object({
  body: z.string().min(1).max(TICKET_LIMITS.commentMax),
  anchor: CommentAnchorRequestSchema.optional(),
});

export const EditCommentRequestSchema = z.object({
  body: z.string().min(1).max(TICKET_LIMITS.commentMax),
});

export const AnswerRequestSchema = z
  .object({
    selectedOption: z.number().int().min(1).optional(),
    text: z.string().max(10_000).optional(),
  })
  .superRefine((v, ctx) => {
    const text = v.text?.trim() ?? '';
    if (v.selectedOption === undefined) {
      if (text.length < 1) {
        ctx.addIssue({ code: 'custom', path: ['text'], message: '답변을 입력하세요(1~10,000자).' });
      }
    } else if (text.length > 2000) {
      ctx.addIssue({
        code: 'custom',
        path: ['text'],
        message: '선택지와 함께 보내는 보충 설명은 2,000자까지입니다.',
      });
    }
  });
export type AnswerRequest = z.infer<typeof AnswerRequestSchema>;

export const ApproveRequestSchema = z.object({
  commitSha: z.string().min(1).max(64),
  baseCommitSha: z.string().min(1).max(64).optional(),
  versionName: z.string().min(1).max(100).optional(),
  artifactSha256: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
  opinion: z.string().max(2000).optional(),
  acknowledgeUnresolved: z.boolean().optional(),
  acknowledgeProtected: z.boolean().optional(),
});

export const RejectRequestSchema = z.object({
  commitSha: z.string().min(1).max(64),
  reason: z.string().min(1).max(10_000),
});

export const APPROVAL_KIND_VALUES = APPROVAL_KINDS;

/** 12 5.1절 `GET /tickets`·`/tickets/board` 질의 */
const multi = <T extends z.ZodType>(s: T) =>
  z.preprocess(
    (v) => (v === undefined ? undefined : Array.isArray(v) ? v : [v]),
    z.array(s).optional(),
  );
const bool = z.preprocess(
  (v) => (v === 'true' || v === '1' ? true : v === 'false' || v === '0' ? false : v),
  z.boolean().optional(),
);
const epoch = z.coerce.number().int().min(0).optional();

export const TicketListQuerySchema = z.object({
  projectId: multi(z.string().min(1)),
  type: multi(TicketTypeSchema),
  status: multi(TicketStatusSchema),
  priority: multi(PrioritySchema),
  waitingFor: multi(WaitingForSchema),
  holdReason: multi(HoldReasonSchema),
  persona: multi(PersonaSchema),
  origin: multi(OriginSchema),
  grade: multi(GradeSchema),
  applyState: multi(ApplyStateSchema),
  label: multi(z.string().min(1)),
  createdFrom: epoch,
  createdTo: epoch,
  updatedFrom: epoch,
  updatedTo: epoch,
  quick: z.enum(['mine', 'running', 'open']).optional(),
  q: z.string().max(200).optional(),
  includeSubtasks: bool,
  includeSetup: bool,
  sort: z.enum(['updated', 'priority', 'created', 'key']).default('updated'),
  order: z.enum(['asc', 'desc']).default('desc'),
});
export type TicketListQuery = z.infer<typeof TicketListQuerySchema>;

export const CommentListQuerySchema = z.object({
  order: z.enum(['asc', 'desc']).default('desc'),
  kind: multi(CommentKindSchema),
});

export const HistoryKindSchema = z.enum(['transition', 'waiting', 'field', 'relation', 'apply']);
