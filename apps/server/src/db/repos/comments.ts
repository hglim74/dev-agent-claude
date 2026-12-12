import { and, asc, eq, inArray, isNotNull, isNull, lt } from 'drizzle-orm';
import { RETENTION_MS } from '@devserver/shared';
import { attachments, commentAnchors, commentRevisions, comments } from '../schema/index.js';
import type { RepoDeps } from './deps.js';

// 07 3.5절·6절: 코멘트·첨부.

export type CommentRow = typeof comments.$inferSelect;
export type AttachmentRow = typeof attachments.$inferSelect;
type CommentInsert = typeof comments.$inferInsert;

export interface CreateCommentInput {
  ticketId: string;
  author: CommentInsert['author'];
  kind: NonNullable<CommentInsert['kind']>;
  body: string;
  source: CommentInsert['source'];
  userId?: string | null;
  runId?: string | null;
  meta?: unknown;
  /** 자동 코멘트 중복 방지. 같은 키가 있으면 새로 만들지 않고 기존 행을 돌려 준다. */
  dedupeKey?: string | null;
}

export function createComment(
  deps: RepoDeps,
  input: CreateCommentInput,
): { comment: CommentRow; created: boolean } {
  return deps.db.transaction((tx) => {
    if (input.dedupeKey) {
      const dup = tx.select().from(comments).where(eq(comments.dedupeKey, input.dedupeKey)).get();
      if (dup) return { comment: dup, created: false };
    }
    const comment = tx
      .insert(comments)
      .values({
        id: deps.ids.next(),
        ticketId: input.ticketId,
        author: input.author,
        kind: input.kind,
        body: input.body,
        source: input.source,
        userId: input.userId ?? null,
        runId: input.runId ?? null,
        metaJson: input.meta === undefined ? null : JSON.stringify(input.meta),
        dedupeKey: input.dedupeKey ?? null,
        createdAt: deps.clock.now(),
      })
      .returning()
      .get();
    return { comment, created: true };
  });
}

export function getComment(deps: RepoDeps, id: string): CommentRow | undefined {
  return deps.db.select().from(comments).where(eq(comments.id, id)).get();
}

export function listComments(
  deps: RepoDeps,
  ticketId: string,
  opts: { includeDeleted?: boolean } = {},
): CommentRow[] {
  const where = opts.includeDeleted
    ? eq(comments.ticketId, ticketId)
    : and(eq(comments.ticketId, ticketId), isNull(comments.deletedAt));
  return deps.db
    .select()
    .from(comments)
    .where(where)
    .orderBy(asc(comments.createdAt), asc(comments.id))
    .all();
}

function saveRevision(
  deps: RepoDeps,
  tx: Parameters<Parameters<RepoDeps['db']['transaction']>[0]>[0],
  c: CommentRow,
): void {
  tx.insert(commentRevisions)
    .values({ id: deps.ids.next(), commentId: c.id, body: c.body, createdAt: deps.clock.now() })
    .run();
}

/** 본문을 고친다. 고치기 전 본문은 `comment_revisions`에 남는다. 삭제된 코멘트는 고칠 수 없다. */
export function editComment(deps: RepoDeps, id: string, body: string): CommentRow | undefined {
  return deps.db.transaction((tx) => {
    const cur = tx.select().from(comments).where(eq(comments.id, id)).get();
    if (!cur || cur.deletedAt !== null) return undefined;
    saveRevision(deps, tx, cur);
    return tx
      .update(comments)
      .set({ body, editedAt: deps.clock.now() })
      .where(eq(comments.id, id))
      .returning()
      .get();
  });
}

/** 관리자 `note`만 삭제(소프트)한다. 본문은 `comment_revisions`에 보존한다(07 6절). */
export function softDeleteNote(deps: RepoDeps, id: string): boolean {
  return deps.db.transaction((tx) => {
    const cur = tx.select().from(comments).where(eq(comments.id, id)).get();
    if (!cur || cur.deletedAt !== null || cur.kind !== 'note' || cur.author !== 'admin') {
      return false;
    }
    saveRevision(deps, tx, cur);
    tx.update(comments).set({ deletedAt: deps.clock.now() }).where(eq(comments.id, id)).run();
    return true;
  });
}

export function listCommentRevisions(deps: RepoDeps, commentId: string) {
  return deps.db
    .select()
    .from(commentRevisions)
    .where(eq(commentRevisions.commentId, commentId))
    .orderBy(asc(commentRevisions.createdAt), asc(commentRevisions.id))
    .all();
}

/** 이 코멘트가 처음 전달된 run을 기록한다(이미 있으면 바꾸지 않음). */
export function markCommentDelivered(deps: RepoDeps, id: string, runId: string): boolean {
  return (
    deps.db
      .update(comments)
      .set({ deliveredRunId: runId })
      .where(and(eq(comments.id, id), isNull(comments.deliveredRunId)))
      .run().changes === 1
  );
}

export type CommentAnchorInput = Omit<typeof commentAnchors.$inferInsert, 'resolvedAt'>;

export function addCommentAnchor(deps: RepoDeps, input: CommentAnchorInput): void {
  deps.db.insert(commentAnchors).values(input).run();
}

export function resolveCommentAnchor(deps: RepoDeps, commentId: string): boolean {
  return (
    deps.db
      .update(commentAnchors)
      .set({ resolvedAt: deps.clock.now() })
      .where(and(eq(commentAnchors.commentId, commentId), isNull(commentAnchors.resolvedAt)))
      .run().changes === 1
  );
}

export function listAnchorsByPath(deps: RepoDeps, path: string) {
  return deps.db.select().from(commentAnchors).where(eq(commentAnchors.path, path)).all();
}

// ---- 첨부 ----

export interface CreateAttachmentInput {
  ticketId: string;
  commentId?: string | null;
  fileName: string;
  storedPath: string;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
}

export function createAttachment(deps: RepoDeps, input: CreateAttachmentInput): AttachmentRow {
  return deps.db
    .insert(attachments)
    .values({
      id: deps.ids.next(),
      ticketId: input.ticketId,
      commentId: input.commentId ?? null,
      fileName: input.fileName,
      storedPath: input.storedPath,
      mimeType: input.mimeType,
      sizeBytes: input.sizeBytes,
      sha256: input.sha256,
      createdAt: deps.clock.now(),
    })
    .returning()
    .get();
}

export function listAttachments(deps: RepoDeps, ticketId: string): AttachmentRow[] {
  return deps.db
    .select()
    .from(attachments)
    .where(and(eq(attachments.ticketId, ticketId), isNull(attachments.deletedAt)))
    .orderBy(asc(attachments.createdAt), asc(attachments.id))
    .all();
}

export function softDeleteAttachment(deps: RepoDeps, id: string): boolean {
  return (
    deps.db
      .update(attachments)
      .set({ deletedAt: deps.clock.now() })
      .where(and(eq(attachments.id, id), isNull(attachments.deletedAt)))
      .run().changes === 1
  );
}

/** 삭제 표시 후 30일이 지난 첨부(파일 삭제 대상). 파일을 지운 뒤 `deleteAttachmentRows`로 행을 지운다. */
export function listExpiredAttachments(deps: RepoDeps): AttachmentRow[] {
  return deps.db
    .select()
    .from(attachments)
    .where(
      and(
        isNotNull(attachments.deletedAt),
        lt(attachments.deletedAt, deps.clock.now() - RETENTION_MS.attachments),
      ),
    )
    .all();
}

export function deleteAttachmentRows(deps: RepoDeps, ids: string[]): number {
  if (ids.length === 0) return 0;
  return deps.db.delete(attachments).where(inArray(attachments.id, ids)).run().changes;
}
