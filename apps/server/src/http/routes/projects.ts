import type { FastifyInstance } from 'fastify';
import {
  ArchiveProjectRequestSchema,
  DeleteProjectRequestSchema,
  ProjectListQuerySchema,
  UpdateProjectRequestSchema,
} from '@devserver/shared';
import type { ProjectService } from '../../workflows/project-service.js';
import { parseWith } from '../errors.js';
import { assertIfMatch, setEtag } from '../if-match.js';
import { adminId, ipOf, reauthChecker } from './helpers.js';

// 12 4.1절: 프로젝트 목록·조회·수정·점검·보관·삭제. 온보딩·import·원격 연결은 별도 Step이다.

export function registerProjectRoutes(
  api: FastifyInstance,
  svc: ProjectService,
  opts: { clientIpHeader: string },
): void {
  const actor = (request: Parameters<typeof adminId>[0]) => ({
    userId: adminId(request),
    ip: ipOf(request, opts.clientIpHeader),
  });

  api.get('/projects', async (request) => {
    const q = parseWith(ProjectListQuerySchema, request.query);
    return { items: svc.list(q) };
  });

  api.get<{ Params: { project: string } }>('/projects/:project', async (request, reply) => {
    const p = svc.get(request.params.project);
    setEtag(reply, p.updatedAt);
    return p;
  });

  api.patch<{ Params: { project: string } }>('/projects/:project', async (request, reply) => {
    const current = svc.get(request.params.project);
    assertIfMatch(request, current.updatedAt, { updatedAt: current.updatedAt });
    const body = parseWith(UpdateProjectRequestSchema, request.body);
    const res = svc.update(request.params.project, request.body, body, actor(request));
    setEtag(reply, res.updatedAt);
    return res;
  });

  api.post<{ Params: { project: string } }>('/projects/:project/check', async (request) =>
    svc.check(request.params.project),
  );

  api.post<{ Params: { project: string } }>(
    '/projects/:project/archive',
    { config: { idempotent: true } },
    async (request) => {
      const b = parseWith(ArchiveProjectRequestSchema, request.body);
      return svc.archive(request.params.project, b, actor(request));
    },
  );

  api.post<{ Params: { project: string } }>('/projects/:project/unarchive', async (request) =>
    svc.unarchive(request.params.project, actor(request)),
  );

  api.get<{ Params: { project: string } }>('/projects/:project/deletion-preview', async (request) =>
    svc.deletionPreview(request.params.project),
  );

  api.post<{ Params: { project: string } }>(
    '/projects/:project/delete',
    { config: { idempotent: true } },
    async (request) => {
      const b = parseWith(DeleteProjectRequestSchema, request.body);
      return svc.delete(request.params.project, b, actor(request), {
        assertReauth: reauthChecker(api, request, opts.clientIpHeader),
      });
    },
  );
}
