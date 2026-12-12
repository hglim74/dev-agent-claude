import { and, asc, desc, eq, inArray, isNotNull, isNull, lt, sql } from 'drizzle-orm';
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
    // ETag(`editedAt ?? createdAt`)가 항상 직전 값보다 커야 한다(12 1.5절).
    const prev = cur.editedAt ?? cur.createdAt;
    const now = deps.clock.now();
    return tx
      .update(comments)
      .set({ body, editedAt: now <= prev ? prev + 1 : now })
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

// ---- 12 6절 조회 ----

export function getCommentAnchor(deps: RepoDeps, commentId: string) {
  return deps.db.select().from(commentAnchors).where(eq(commentAnchors.commentId, commentId)).get();
}

export function listAnchorsFor(deps: RepoDeps, commentIds: string[]) {
  if (commentIds.length === 0) return [];
  return deps.db
    .select()
    .from(commentAnchors)
    .where(inArray(commentAnchors.commentId, commentIds))
    .all();
}

export function unresolveCommentAnchor(deps: RepoDeps, commentId: string): boolean {
  return (
    deps.db
      .update(commentAnchors)
      .set({ resolvedAt: null })
      .where(and(eq(commentAnchors.commentId, commentId), isNotNull(commentAnchors.resolvedAt)))
      .run().changes === 1
  );
}

/** 티켓의 해결되지 않은 앵커 코멘트(문서 경로 목록 한정, 삭제된 코멘트 제외) 수 */
export function countUnresolvedAnchors(deps: RepoDeps, ticketId: string, paths: string[]): number {
  if (paths.length === 0) return 0;
  return deps.db
    .select({ id: comments.id })
    .from(comments)
    .innerJoin(commentAnchors, eq(commentAnchors.commentId, comments.id))
    .where(
      and(
        eq(comments.ticketId, ticketId),
        isNull(comments.deletedAt),
        isNull(commentAnchors.resolvedAt),
        inArray(commentAnchors.path, paths),
      ),
    )
    .all().length;
}

export interface CommentPageOptions {
  order: 'asc' | 'desc';
  kinds?: string[];
  limit: number;
  cursor?: { sort: number; id: string };
}

/** 삭제된 코멘트도 자리 표시로 포함한다(04 4.4절). `limit + 1`건을 읽는다. */
export function listCommentsPage(
  deps: RepoDeps,
  ticketId: string,
  o: CommentPageOptions,
): CommentRow[] {
  const conds = [eq(comments.ticketId, ticketId)];
  if (o.kinds && o.kinds.length > 0) conds.push(inArray(comments.kind, o.kinds as never[]));
  if (o.cursor) {
    conds.push(
      o.order === 'asc'
        ? sql`(${comments.createdAt}, ${comments.id}) > (${o.cursor.sort}, ${o.cursor.id})`
        : sql`(${comments.createdAt}, ${comments.id}) < (${o.cursor.sort}, ${o.cursor.id})`,
    );
  }
  const dir = o.order === 'asc' ? asc : desc;
  return deps.db
    .select()
    .from(comments)
    .where(and(...conds))
    .orderBy(dir(comments.createdAt), dir(comments.id))
    .limit(o.limit + 1)
    .all();
}

export function getAttachment(deps: RepoDeps, id: string): AttachmentRow | undefined {
  return deps.db.select().from(attachments).where(eq(attachments.id, id)).get();
}

export function listAttachmentsOfComments(deps: RepoDeps, commentIds: string[]): AttachmentRow[] {
  if (commentIds.length === 0) return [];
  return deps.db
    .select()
    .from(attachments)
    .where(and(inArray(attachments.commentId, commentIds), isNull(attachments.deletedAt)))
    .orderBy(asc(attachments.createdAt), asc(attachments.id))
    .all();
}

/** 설명에 붙은 첨부(코멘트에 속하지 않음) */
export function listDescriptionAttachments(deps: RepoDeps, ticketId: string): AttachmentRow[] {
  return deps.db
    .select()
    .from(attachments)
    .where(
      and(
        eq(attachments.ticketId, ticketId),
        isNull(attachments.commentId),
        isNull(attachments.deletedAt),
      ),
    )
    .orderBy(asc(attachments.createdAt), asc(attachments.id))
    .all();
}

export function countAttachmentsOf(
  deps: RepoDeps,
  ticketId: string,
  commentId: string | null,
): number {
  return deps.db
    .select({ id: attachments.id })
    .from(attachments)
    .where(
      and(
        eq(attachments.ticketId, ticketId),
        commentId === null ? isNull(attachments.commentId) : eq(attachments.commentId, commentId),
        isNull(attachments.deletedAt),
      ),
    )
    .all().length;
}
