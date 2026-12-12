import { describe, expect, it } from 'vitest';
import {
  CommentSchema,
  CreateTicketRequestSchema,
  ErrorResponseSchema,
  PAGE_LIMIT_MAX,
  PageQuerySchema,
  TicketSummarySchema,
  buildErrorResponse,
  isCommonErrorCode,
  pageSchema,
  zodIssuesToDetails,
} from './index.js';

const summary = {
  id: '01JA',
  projectId: '01JP',
  number: 12,
  key: 'SHOP-12',
  type: 'issue',
  title: '로그인 오류',
  status: 'open',
  waitingFor: 'none',
  holdReason: null,
  waitingSinceAt: null,
  priority: 'medium',
  labels: [],
  parentId: null,
  planOrder: null,
  running: false,
  progress: null,
  origin: 'admin',
  persona: null,
  activePersona: null,
  grade: null,
  applyState: null,
  blockedBy: null,
  createdAt: 1,
  updatedAt: 2,
  completedAt: null,
  etag: '"2"',
};

describe('errors', () => {
  it('오류 응답을 만들고 스키마로 검증한다', () => {
    const res = buildErrorResponse({
      code: 'state_conflict',
      message: '상태가 바뀌었습니다.',
      requestId: 'r1',
    });
    expect(ErrorResponseSchema.safeParse(res).success).toBe(true);
    expect(res.error.details).toEqual([]);
    expect(res.error.current).toBeNull();
    expect(isCommonErrorCode('not_found')).toBe(true);
    expect(isCommonErrorCode('toString')).toBe(false);
  });

  it('필드 누락은 거부한다', () => {
    expect(ErrorResponseSchema.safeParse({ error: { code: 'x' } }).success).toBe(false);
  });

  it('zod 오류를 details로 바꾼다(전부 담는다)', () => {
    const r = CreateTicketRequestSchema.safeParse({ type: 'issue', title: '', priority: 'x' });
    expect(r.success).toBe(false);
    if (!r.success) {
      const paths = zodIssuesToDetails(r.error).map((d) => d.path);
      expect(paths).toContain('title');
      expect(paths).toContain('priority');
    }
  });
});

describe('pagination', () => {
  it('기본값 50, 최대 200, 범위 밖은 거부', () => {
    expect(PageQuerySchema.parse({}).limit).toBe(50);
    expect(PageQuerySchema.parse({ limit: '200' }).limit).toBe(PAGE_LIMIT_MAX);
    expect(PageQuerySchema.safeParse({ limit: '201' }).success).toBe(false);
    expect(PageQuerySchema.safeParse({ limit: '0' }).success).toBe(false);
  });

  it('페이지 응답 스키마', () => {
    const page = pageSchema(TicketSummarySchema);
    expect(page.safeParse({ items: [summary], nextCursor: null, totalCount: 1 }).success).toBe(
      true,
    );
    expect(page.safeParse({ items: [summary] }).success).toBe(false);
  });
});

describe('ticket schemas', () => {
  it('정상 티켓 요약', () => {
    expect(TicketSummarySchema.safeParse(summary).success).toBe(true);
  });

  it('필드 누락·범위 밖 값을 거부한다', () => {
    const missing: Record<string, unknown> = { ...summary };
    delete missing.etag;
    expect(TicketSummarySchema.safeParse(missing).success).toBe(false);
    expect(TicketSummarySchema.safeParse({ ...summary, status: 'failed' }).success).toBe(false);
    expect(TicketSummarySchema.safeParse({ ...summary, key: 'shop-1' }).success).toBe(false);
    expect(TicketSummarySchema.safeParse({ ...summary, labels: Array(11).fill('a') }).success).toBe(
      false,
    );
  });

  it('티켓 생성 요청: 기본값 적용, 제목 길이·유형 제한', () => {
    const ok = CreateTicketRequestSchema.parse({ type: 'issue', title: '제목' });
    expect(ok.priority).toBe('medium');
    expect(ok.labels).toEqual([]);
    expect(CreateTicketRequestSchema.safeParse({ type: 'subtask', title: 'x' }).success).toBe(
      false,
    );
    expect(
      CreateTicketRequestSchema.safeParse({ type: 'issue', title: 'a'.repeat(121) }).success,
    ).toBe(false);
  });

  it('코멘트 본문은 20,000자까지', () => {
    const base = {
      id: 'c',
      ticketId: 't',
      author: 'ai',
      kind: 'progress',
      body: 'a'.repeat(20000),
      source: 'server',
      userId: null,
      runId: 'r',
      persona: 'impl_backend',
      meta: null,
      editedAt: null,
      deletedAt: null,
      createdAt: 1,
      attachments: [],
      decisionRequestId: null,
      approvalId: null,
      etag: '"1"',
    };
    expect(CommentSchema.safeParse(base).success).toBe(true);
    expect(CommentSchema.safeParse({ ...base, body: 'a'.repeat(20001) }).success).toBe(false);
    expect(CommentSchema.safeParse({ ...base, kind: 'unknown' }).success).toBe(false);
  });
});
