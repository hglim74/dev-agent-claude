import { z } from 'zod';
import { MEETING_ITEM_TICKET_TYPES, MEETING_LIMITS } from '../meeting.js';
import { PRIORITIES } from '../status.js';

// 12 미팅 API: 요청 스키마(23 3~7절).

/** 글자 수는 코드 포인트 기준이다(12 발언 길이 규칙). */
function codePointLength(s: string): number {
  return [...s].length;
}

const trimmed = (min: number, max: number, emptyMessage: string) =>
  z
    .string()
    .transform((s) => s.trim())
    .refine((s) => codePointLength(s) >= min, { message: emptyMessage })
    .refine((s) => codePointLength(s) <= max, { message: `${max}자 이하여야 합니다` });

/** `POST /projects/{project}/meetings` */
export const CreateMeetingRequestSchema = z.object({
  title: trimmed(1, MEETING_LIMITS.titleMax, '이름을 입력하세요').nullish(),
  agenda: z
    .string()
    .refine((s) => codePointLength(s) <= MEETING_LIMITS.agendaMax, {
      message: `${MEETING_LIMITS.agendaMax}자 이하여야 합니다`,
    })
    .optional(),
});
export type CreateMeetingRequest = z.infer<typeof CreateMeetingRequestSchema>;

/** `PATCH .../meetings/{meeting}`: 이름만 바꾼다. */
export const UpdateMeetingRequestSchema = z.object({
  title: trimmed(1, MEETING_LIMITS.titleMax, '이름을 입력하세요'),
});
export type UpdateMeetingRequest = z.infer<typeof UpdateMeetingRequestSchema>;

/** `POST .../messages`: 멘션은 서버가 본문에서 찾는다. */
export const SendMeetingMessageRequestSchema = z.object({
  body: trimmed(1, MEETING_LIMITS.bodyMax, '내용을 입력하세요'),
});
export type SendMeetingMessageRequest = z.infer<typeof SendMeetingMessageRequestSchema>;

export const MeetingMessagesQuerySchema = z
  .object({
    order: z.enum(['desc', 'asc']).default('desc'),
    limit: z.coerce.number().int().min(1).max(200).default(50),
    cursor: z.string().optional(),
    afterSeq: z.coerce.number().int().min(0).optional(),
  })
  .refine((q) => q.afterSeq === undefined || q.order === 'asc', {
    message: 'afterSeq는 order=asc에서만 쓸 수 있습니다',
    path: ['afterSeq'],
  });
export type MeetingMessagesQuery = z.infer<typeof MeetingMessagesQuerySchema>;

export const MeetingListQuerySchema = z.object({
  status: z.enum(['open', 'all']).default('open'),
});

/** preview·approve 공통 항목 입력(편집값은 저장하지 않고 요청으로만 받는다). */
export const MeetingItemInputSchema = z.object({
  itemId: z.string().min(1),
  title: z.string().optional(),
  description: z.string().optional(),
  type: z.string().optional(),
  priority: z.string().optional(),
  confirmDuplicateTitle: z.boolean().optional(),
});
export type MeetingItemInput = z.infer<typeof MeetingItemInputSchema>;

/**
 * 항목별 값 검증(제목 1~120자·유형·우선순위). 실패는 요청 전체가 아니라 그 항목의
 * `invalid`가 되므로(12 ItemResult) 요청 스키마와 분리해 둔다.
 */
export function validateMeetingItemInput(
  input: MeetingItemInput,
): { path: string; message: string }[] {
  const errors: { path: string; message: string }[] = [];
  if (input.title !== undefined) {
    const n = codePointLength(input.title.trim());
    if (n < 1) errors.push({ path: 'title', message: '제목을 입력하세요' });
    else if (n > MEETING_LIMITS.itemTitleMax)
      errors.push({
        path: 'title',
        message: `제목은 ${MEETING_LIMITS.itemTitleMax}자 이하여야 합니다`,
      });
  }
  if (
    input.description !== undefined &&
    codePointLength(input.description) > MEETING_LIMITS.itemDescriptionMax
  )
    errors.push({
      path: 'description',
      message: `설명은 ${MEETING_LIMITS.itemDescriptionMax}자 이하여야 합니다`,
    });
  if (
    input.type !== undefined &&
    !(MEETING_ITEM_TICKET_TYPES as readonly string[]).includes(input.type)
  )
    errors.push({ path: 'type', message: '만들 수 없는 티켓 유형입니다' });
  if (input.priority !== undefined && !(PRIORITIES as readonly string[]).includes(input.priority))
    errors.push({ path: 'priority', message: '우선순위가 올바르지 않습니다' });
  return errors;
}

/** `POST .../items/preview` */
export const PreviewMeetingItemsRequestSchema = z.object({
  items: z.array(MeetingItemInputSchema).min(1).max(MEETING_LIMITS.itemsPerApprove),
});
/** `POST .../items/approve`: 1~10개. */
export const ApproveMeetingItemsRequestSchema = PreviewMeetingItemsRequestSchema;
export type ApproveMeetingItemsRequest = z.infer<typeof ApproveMeetingItemsRequestSchema>;
