import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { SPEC_APPROVAL_STATUSES } from '@devserver/shared';
import type { SpecService } from '../../workflows/spec/service.js';
import { parseWith } from '../errors.js';

// 12 8.1절: spec 문서 조회(트리·검색·파일·원문·이력·diff). 편집·복원·동기화는 8.2절(Step 43)이다.

const bool = z
  .union([z.boolean(), z.enum(['true', 'false', '1', '0'])])
  .transform((v) => v === true || v === 'true' || v === '1');
const ref = z.string().min(1).max(64).optional();

const TreeQuery = z.object({
  ref,
  // 같은 키를 반복하면 OR이다(`?approvalStatus=draft&approvalStatus=approved`)
  approvalStatus: z
    .union([z.enum(SPEC_APPROVAL_STATUSES), z.array(z.enum(SPEC_APPROVAL_STATUSES))])
    .optional()
    .transform((v) => (v === undefined ? [] : Array.isArray(v) ? v : [v])),
  includeDeprecated: bool.optional(),
});
const SearchQuery = z.object({ q: z.string().max(200), ref });
const FileQuery = z.object({
  path: z.string().min(1).max(1024),
  ref,
  commit: z.string().max(64).optional(),
  render: bool.optional(),
});
const HistoryQuery = z.object({ path: z.string().min(1).max(1024), ref });
const DiffQuery = z.object({
  path: z.string().min(1).max(1024).optional(),
  from: z.string().max(64).optional(),
  to: z.string().max(64).optional(),
  ticket: z.string().max(64).optional(),
});

export function registerSpecRoutes(api: FastifyInstance, svc: SpecService): void {
  api.get<{ Params: { project: string } }>('/projects/:project/spec/branches', async (request) =>
    svc.branches(request.params.project),
  );

  api.get<{ Params: { project: string } }>('/projects/:project/spec/tree', async (request) => {
    const q = parseWith(TreeQuery, request.query);
    return svc.tree(request.params.project, {
      ...(q.ref ? { ref: q.ref } : {}),
      approvalStatus: q.approvalStatus,
      includeDeprecated: q.includeDeprecated ?? false,
    });
  });

  api.get<{ Params: { project: string } }>('/projects/:project/spec/search', async (request) => {
    const q = parseWith(SearchQuery, request.query);
    return svc.search(request.params.project, q.q, q.ref);
  });

  api.get<{ Params: { project: string } }>('/projects/:project/spec/file', async (request) => {
    const q = parseWith(FileQuery, request.query);
    return svc.file(request.params.project, {
      path: q.path,
      ...(q.ref ? { ref: q.ref } : {}),
      ...(q.commit ? { commit: q.commit } : {}),
      render: q.render ?? false,
    });
  });

  api.get<{ Params: { project: string } }>(
    '/projects/:project/spec/raw',
    async (request, reply) => {
      const q = parseWith(FileQuery, request.query);
      const r = await svc.raw(request.params.project, {
        path: q.path,
        ...(q.ref ? { ref: q.ref } : {}),
        ...(q.commit ? { commit: q.commit } : {}),
      });
      return reply
        .header('content-type', 'text/plain; charset=utf-8')
        .header('x-content-type-options', 'nosniff')
        .header(
          'content-disposition',
          `attachment; filename*=UTF-8''${encodeURIComponent(r.fileName)}`,
        )
        .send(r.content);
    },
  );

  api.get<{ Params: { project: string } }>('/projects/:project/spec/history', async (request) => {
    const q = parseWith(HistoryQuery, request.query);
    return svc.history(request.params.project, q.path, q.ref);
  });

  api.get<{ Params: { project: string } }>('/projects/:project/spec/diff', async (request) => {
    const q = parseWith(DiffQuery, request.query);
    return svc.diff(request.params.project, {
      ...(q.path !== undefined ? { path: q.path } : {}),
      ...(q.from !== undefined ? { from: q.from } : {}),
      ...(q.to !== undefined ? { to: q.to } : {}),
      ...(q.ticket !== undefined ? { ticket: q.ticket } : {}),
    });
  });

  api.get<{ Params: { ticket: string } }>('/tickets/:ticket/spec/changes', async (request) =>
    svc.ticketChanges(request.params.ticket),
  );
}
