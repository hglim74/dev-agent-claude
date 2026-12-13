import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  AddSubtaskRequestSchema,
  CreateTicketRequestSchema,
  RelationRequestSchema,
  SubtaskOrderRequestSchema,
  TICKET_ACTIONS,
  TicketActionRequestSchema,
  TicketListQuerySchema,
  UpdateTicketRequestSchema,
  type TicketAction,
} from '@devserver/shared';
import type { TicketService } from '../../workflows/ticket-service.js';
import { notFound, parseWith } from '../errors.js';
import { assertIfMatch, makeEtag, setEtag } from '../if-match.js';
import { buildPage, cursorFingerprint, decodeCursor, parsePageQuery } from '../pagination.js';
import { adminId, created, readBody } from './helpers.js';

// 12 5절: 티켓 조회·생성·변경·관계·하위 티켓·동작.

export function registerTicketRoutes(api: FastifyInstance, svc: TicketService): void {
  api.get('/tickets', async (request) => {
    const q = parseWith(TicketListQuerySchema, request.query);
    const page = parsePageQuery(request.query);
    const fp = cursorFingerprint({ ...q });
    const cursor = page.cursor ? decodeCursor(page.cursor, fp) : undefined;
    const res = svc.list(q, { limit: page.limit, ...(cursor ? { cursor } : {}) });
    const p = buildPage(res.rows, page.limit, fp, (row) => ({
      sort: res.sortValue(row),
      id: row.id,
    }));
    return { items: res.summaries(p.items), nextCursor: p.nextCursor, totalCount: res.totalCount };
  });

  api.get('/tickets/board', async (request) => {
    const q = parseWith(TicketListQuerySchema, request.query);
    return { columns: svc.board(q) };
  });

  api.get('/labels', async (request) => {
    const { projectId } = parseWith(z.object({ projectId: z.string().min(1) }), request.query);
    return { items: svc.labels(projectId) };
  });

  api.get<{ Params: { ticket: string } }>('/tickets/:ticket', async (request, reply) => {
    const t = svc.detail(request.params.ticket);
    setEtag(reply, t.updatedAt);
    return t;
  });

  api.get<{ Params: { ticket: string } }>('/tickets/:ticket/history', async (request) => {
    const items = svc.history(request.params.ticket);
    const page = parsePageQuery(request.query);
    const fp = cursorFingerprint({ ticket: request.params.ticket });
    const start = page.cursor ? decodeCursor(page.cursor, fp) : undefined;
    const from = start ? items.findIndex((e) => e.id === start.id) + 1 : 0;
    const slice = items.slice(from, from + page.limit + 1);
    const p = buildPage(slice, page.limit, fp, (e) => ({ sort: e.createdAt, id: e.id }));
    return { items: p.items, nextCursor: p.nextCursor };
  });

  api.get<{ Params: { ticket: string } }>('/tickets/:ticket/subtasks', async (request) => ({
    items: svc.subtasks(request.params.ticket),
  }));

  api.get<{ Params: { ticket: string } }>('/tickets/:ticket/plans', async (request) => {
    const { kind } = parseWith(
      (await import('zod')).z.object({
        kind: (await import('zod')).z.enum(['impl', 'spec']).default('impl'),
      }),
      request.query,
    );
    return { items: svc.plans(request.params.ticket, kind) };
  });

  api.post<{ Params: { project: string } }>(
    '/projects/:project/tickets',
    { config: { idempotent: true } },
    async (request, reply) => {
      const { payload, files } = await readBody(request);
      const input = parseWith(CreateTicketRequestSchema, payload);
      const t = svc.create(request.params.project, input, adminId(request), files);
      setEtag(reply, t.updatedAt);
      return created(reply, t);
    },
  );

  api.patch<{ Params: { ticket: string } }>('/tickets/:ticket', async (request, reply) => {
    svc.assertNoImmutable(request.body);
    const patch = parseWith(UpdateTicketRequestSchema.strict(), request.body);
    const res = svc.update(
      request.params.ticket,
      patch,
      (t) =>
        assertIfMatch(request, t.updatedAt, {
          status: t.status,
          waitingFor: t.waitingFor,
          holdReason: t.holdReason,
          updatedAt: t.updatedAt,
          etag: makeEtag(t.updatedAt),
        }),
      adminId(request),
    );
    setEtag(reply, res.ticket.updatedAt);
    return res;
  });

  api.post<{ Params: { ticket: string } }>('/tickets/:ticket/relations', async (request, reply) => {
    const b = parseWith(RelationRequestSchema, request.body);
    return created(
      reply,
      svc.addRelation(request.params.ticket, b.kind, b.target, adminId(request)),
    );
  });

  api.delete<{ Params: { ticket: string; kind: string; target: string } }>(
    '/tickets/:ticket/relations/:kind/:target',
    async (request, reply) => {
      const kind = parseWith(RelationRequestSchema.shape.kind, request.params.kind);
      svc.removeRelation(request.params.ticket, kind, request.params.target, adminId(request));
      return reply.code(204).send();
    },
  );

  api.post<{ Params: { ticket: string } }>(
    '/tickets/:ticket/subtasks',
    { config: { idempotent: true } },
    async (request, reply) => {
      const b = parseWith(AddSubtaskRequestSchema, request.body);
      return created(reply, svc.addSubtask(request.params.ticket, b, adminId(request)));
    },
  );

  api.put<{ Params: { ticket: string } }>('/tickets/:ticket/subtasks/order', async (request) => {
    const b = parseWith(SubtaskOrderRequestSchema, request.body);
    return {
      items: svc.reorderSubtasks(request.params.ticket, b.ids, (parent) =>
        assertIfMatch(request, parent.updatedAt, { updatedAt: parent.updatedAt }),
      ),
    };
  });

  api.get<{ Params: { ticket: string } }>('/tickets/:ticket/cancel-preview', async (request) =>
    svc.cancelPreview(request.params.ticket),
  );

  api.get<{ Params: { ticket: string } }>('/tickets/:ticket/branch', async (request) =>
    svc.branchInfo(request.params.ticket),
  );

  // 12 8.3절: 변경 되돌리기 — 연관된 `issue` 티켓을 만든다(09 8절).
  api.post<{ Params: { ticket: string } }>(
    '/tickets/:ticket/revert',
    { config: { idempotent: true } },
    async (request, reply) => {
      const b = parseWith(
        z.object({
          mergeCommitSha: z.string().min(7).max(64),
          reason: z.string().min(1).max(10_000),
          priority: CreateTicketRequestSchema.shape.priority.optional(),
        }),
        request.body,
      );
      const t = await svc.revertTicket(request.params.ticket, b, adminId(request));
      return created(reply, t);
    },
  );

  api.post<{ Params: { ticket: string; action: string } }>(
    '/tickets/:ticket/actions/:action',
    { config: { idempotent: true } },
    async (request) => {
      const action = request.params.action;
      if (!(TICKET_ACTIONS as readonly string[]).includes(action))
        throw notFound('알 수 없는 동작입니다.');
      const b = parseWith(TicketActionRequestSchema, request.body);
      return svc.act(request.params.ticket, action as TicketAction, b, adminId(request));
    },
  );
}
