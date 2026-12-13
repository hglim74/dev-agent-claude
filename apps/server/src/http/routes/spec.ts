import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { SPEC_APPROVAL_STATUSES } from '@devserver/shared';
import type { SpecService } from '../../workflows/spec/service.js';
import type { SpecEditService } from '../../workflows/spec/edit.js';
import { parseWith, validationFailed } from '../errors.js';
import { adminId, ipOf, readBody } from './helpers.js';

// 12 8.1절: spec 문서 조회(트리·검색·파일·원문·이력·diff), 8.2절: 편집·복원·동기화, 8.3절: commit 조회·연결.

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

const PathStr = z.string().min(1).max(1024);
const Summary = z.string().min(1).max(200);
const Base = z
  .string()
  .regex(/^[0-9a-f]{40,64}$/i)
  .nullable();
const EditPayload = z.object({ path: PathStr, baseBlobSha: Base, summary: Summary }).strict();
const RenamePayload = z
  .object({ from: PathStr, to: PathStr, baseBlobSha: Base, summary: Summary })
  .strict();
const DeletePayload = z.object({ path: PathStr, baseBlobSha: Base, summary: Summary }).strict();
const RestorePayload = z
  .object({
    path: PathStr,
    fromCommitSha: z.string().min(7).max(64),
    baseBlobSha: Base,
    summary: Summary,
  })
  .strict();
const ApproveCurrentPayload = z
  .object({ path: PathStr, blobSha: z.string().regex(/^[0-9a-f]{40,64}$/i) })
  .strict();
const ExternalCommitPayload = z
  .object({ paths: z.array(PathStr).min(1).max(200), summary: Summary })
  .strict();
const LinkPayload = z.object({ ticket: z.string().min(1).max(64) }).strict();

export interface SpecRouteOptions {
  edit?: SpecEditService;
  clientIpHeader?: string;
}

export function registerSpecRoutes(
  api: FastifyInstance,
  svc: SpecService,
  opts: SpecRouteOptions = {},
): void {
  const edit = opts.edit;
  if (edit) registerEditRoutes(api, edit, opts.clientIpHeader ?? 'x-forwarded-for');
  api.get<{ Params: { project: string } }>('/projects/:project/spec/branches', async (request) =>
    svc.branches(request.params.project),
  );

  api.get<{ Params: { project: string } }>('/projects/:project/spec/tree', async (request) => {
    const q = parseWith(TreeQuery, request.query);
    // 06 10절: 문서 페이지를 열 때 외부 변경을 감지한다(실패해도 조회는 계속).
    if (edit) await edit.detectQuietly(request.params.project);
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

function registerEditRoutes(api: FastifyInstance, edit: SpecEditService, ipHeader: string): void {
  const audit = (
    request: Parameters<typeof adminId>[0],
    action: string,
    targetId: string,
    after: Record<string, unknown>,
  ): void => {
    api.authz?.service.audit(action, 'success', {
      userId: request.userId,
      ip: ipOf(request, ipHeader),
      targetType: 'spec',
      targetId,
      after,
    });
  };

  api.put<{ Params: { ticket: string } }>(
    '/tickets/:ticket/spec/file',
    { config: { idempotent: true } },
    async (request) => {
      adminId(request);
      if (!request.isMultipart()) {
        throw validationFailed([{ path: 'body', message: 'multipart/form-data가 필요합니다.' }]);
      }
      const { payload, files } = await readBody(request);
      const b = parseWith(EditPayload, payload);
      const file = files[0];
      if (!file || files.length !== 1) {
        throw validationFailed([{ path: 'files', message: '본문 파일 1개가 필요합니다.' }]);
      }
      const res = await edit.editFile(request.params.ticket, b, file.data);
      audit(request, 'spec.edit', request.params.ticket, {
        path: b.path,
        commitSha: res.commitSha,
      });
      return res;
    },
  );

  api.post<{ Params: { ticket: string } }>(
    '/tickets/:ticket/spec/rename',
    { config: { idempotent: true } },
    async (request) => {
      adminId(request);
      const b = parseWith(RenamePayload, request.body);
      const res = await edit.renameFile(request.params.ticket, b);
      audit(request, 'spec.rename', request.params.ticket, { from: b.from, to: b.to });
      return res;
    },
  );

  api.post<{ Params: { ticket: string } }>(
    '/tickets/:ticket/spec/delete',
    { config: { idempotent: true } },
    async (request) => {
      adminId(request);
      const b = parseWith(DeletePayload, request.body);
      const res = await edit.deleteFile(request.params.ticket, b);
      audit(request, 'spec.delete', request.params.ticket, { path: b.path });
      return res;
    },
  );

  api.post<{ Params: { ticket: string } }>(
    '/tickets/:ticket/spec/restore',
    { config: { idempotent: true } },
    async (request) => {
      adminId(request);
      const b = parseWith(RestorePayload, request.body);
      const res = await edit.restore(request.params.ticket, b);
      audit(request, 'spec.restore', request.params.ticket, {
        path: b.path,
        from: b.fromCommitSha,
      });
      return res;
    },
  );

  api.post<{ Params: { project: string } }>(
    '/projects/:project/spec/approve-current',
    { config: { idempotent: true } },
    async (request) => {
      const admin = adminId(request);
      const b = parseWith(ApproveCurrentPayload, request.body);
      const res = await edit.approveCurrent(request.params.project, b, admin);
      audit(request, 'spec.approve_current', request.params.project, {
        path: b.path,
        blobSha: b.blobSha,
      });
      return res;
    },
  );

  api.post<{ Params: { project: string } }>('/projects/:project/spec/sync', async (request) => {
    adminId(request);
    return edit.sync(request.params.project);
  });

  api.post<{ Params: { project: string } }>(
    '/projects/:project/spec/external-commit',
    { config: { idempotent: true } },
    async (request) => {
      adminId(request);
      const b = parseWith(ExternalCommitPayload, request.body);
      const res = await edit.externalCommit(request.params.project, b);
      audit(request, 'spec.external_commit', request.params.project, {
        paths: b.paths,
        commitSha: res.commitSha,
      });
      return res;
    },
  );

  api.get<{ Params: { project: string; sha: string } }>(
    '/projects/:project/commits/:sha',
    async (request) => edit.commitInfo(request.params.project, request.params.sha),
  );

  api.put<{ Params: { project: string; sha: string } }>(
    '/projects/:project/commits/:sha/ticket',
    async (request) => {
      adminId(request);
      const b = parseWith(LinkPayload, request.body);
      return edit.linkCommit(request.params.project, request.params.sha, b.ticket);
    },
  );
}
