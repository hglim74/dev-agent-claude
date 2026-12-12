import type { FastifyInstance } from 'fastify';
import {
  CommentListQuerySchema,
  EditCommentRequestSchema,
  PostCommentRequestSchema,
} from '@devserver/shared';
import type { DialogService } from '../../workflows/dialog-service.js';
import { parseWith } from '../errors.js';
import { assertIfMatch, setEtag } from '../if-match.js';
import { buildPage, cursorFingerprint, decodeCursor, parsePageQuery } from '../pagination.js';
import { adminId, created, readBody } from './helpers.js';

// 12 6절: 코멘트.

export function registerCommentRoutes(api: FastifyInstance, dialog: DialogService): void {
  api.get<{ Params: { ticket: string } }>('/tickets/:ticket/comments', async (request) => {
    const q = parseWith(CommentListQuerySchema, request.query);
    const page = parsePageQuery(request.query);
    const fp = cursorFingerprint({ ticket: request.params.ticket, order: q.order, kind: q.kind });
    const cursor = page.cursor ? decodeCursor(page.cursor, fp) : undefined;
    const res = dialog.listComments(request.params.ticket, {
      order: q.order,
      kinds: q.kind,
      limit: page.limit,
      cursor,
    });
    const p = buildPage(res.rows, page.limit, fp, (c) => ({ sort: res.sortValue(c), id: c.id }));
    return { items: res.dtos(p.items), nextCursor: p.nextCursor };
  });

  api.get<{ Params: { id: string } }>('/comments/:id', async (request, reply) => {
    const { dto, etagValue } = dialog.comment(request.params.id);
    setEtag(reply, etagValue);
    return dto;
  });

  api.post<{ Params: { ticket: string } }>(
    '/tickets/:ticket/comments',
    { config: { idempotent: true } },
    async (request, reply) => {
      const { payload, files } = await readBody(request);
      const b = parseWith(PostCommentRequestSchema, payload);
      return created(reply, dialog.postNote(request.params.ticket, b, adminId(request), files));
    },
  );

  api.patch<{ Params: { id: string } }>('/comments/:id', async (request, reply) => {
    const b = parseWith(EditCommentRequestSchema, request.body);
    const dto = dialog.editNote(request.params.id, b.body, (v) =>
      assertIfMatch(request, v, { etagValue: v }),
    );
    setEtag(reply, dto.editedAt ?? dto.createdAt);
    return dto;
  });

  api.delete<{ Params: { id: string } }>('/comments/:id', async (request, reply) => {
    dialog.deleteNote(request.params.id, (v) => assertIfMatch(request, v, { etagValue: v }));
    return reply.code(204).send();
  });

  api.get<{ Params: { id: string } }>('/comments/:id/revisions', async (request) => ({
    items: dialog.revisions(request.params.id),
  }));

  api.post<{ Params: { id: string } }>('/comments/:id/resolve', async (request) =>
    dialog.setResolved(request.params.id, true),
  );
  api.post<{ Params: { id: string } }>('/comments/:id/unresolve', async (request) =>
    dialog.setResolved(request.params.id, false),
  );
}
