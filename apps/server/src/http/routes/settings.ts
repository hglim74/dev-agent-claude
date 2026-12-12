import type { FastifyInstance } from 'fastify';
import { SettingsPatchRequestSchema } from '@devserver/shared';
import { findTicketByKeyAnywhere, getTicket } from '../../db/repos/index.js';
import type { RepoDeps } from '../../db/repos/index.js';
import type { ProjectService } from '../../workflows/project-service.js';
import type { SettingsService, SettingsTarget } from '../../workflows/settings-service.js';
import { ApiError, notFound, parseWith } from '../errors.js';
import { assertIfMatch, setEtag } from '../if-match.js';
import { adminId, ipOf, reauthChecker } from './helpers.js';

// 12 4.4절: 전역·프로젝트·티켓 설정 조회·수정.

export function registerSettingsRoutes(
  api: FastifyInstance,
  d: {
    settings: SettingsService;
    projects: ProjectService;
    repo: RepoDeps;
    clientIpHeader: string;
  },
): void {
  const actor = (request: Parameters<typeof adminId>[0]) => ({
    userId: adminId(request),
    ip: ipOf(request, d.clientIpHeader),
  });

  api.get('/settings', async (request, reply) => {
    void request;
    const v = d.settings.view({ layer: 'global' });
    setEtag(reply, v.etag);
    return { items: v.items };
  });

  api.patch('/settings', async (request, reply) => {
    const target: SettingsTarget = { layer: 'global' };
    assertIfMatch(request, d.settings.etagOf(target), { etag: d.settings.etagOf(target) });
    const body = parseWith(SettingsPatchRequestSchema, request.body);
    const v = await d.settings.patch(target, body, actor(request), {
      assertReauth: reauthChecker(api, request, d.clientIpHeader),
    });
    setEtag(reply, v.etag);
    return { items: v.items };
  });

  api.get<{ Params: { project: string } }>(
    '/projects/:project/settings',
    async (request, reply) => {
      const p = d.projects.resolve(request.params.project);
      const v = d.settings.view({ layer: 'project', projectId: p.id }, p);
      setEtag(reply, v.etag);
      return { items: v.items };
    },
  );

  api.patch<{ Params: { project: string } }>(
    '/projects/:project/settings',
    async (request, reply) => {
      const p = d.projects.resolve(request.params.project);
      const target: SettingsTarget = { layer: 'project', projectId: p.id };
      assertIfMatch(request, d.settings.etagOf(target), { etag: d.settings.etagOf(target) });
      const body = parseWith(SettingsPatchRequestSchema, request.body);
      const v = await d.settings.patch(target, body, actor(request), {
        project: p,
        assertReauth: reauthChecker(api, request, d.clientIpHeader),
      });
      setEtag(reply, v.etag);
      return { items: v.items };
    },
  );

  const ticketOf = (ref: string) => {
    const t = getTicket(d.repo, ref) ?? findTicketByKeyAnywhere(d.repo, ref);
    if (!t) throw notFound('티켓을 찾을 수 없습니다.');
    return t;
  };

  api.get<{ Params: { ticket: string } }>('/tickets/:ticket/settings', async (request, reply) => {
    const t = ticketOf(request.params.ticket);
    const v = d.settings.view({ layer: 'ticket', projectId: t.projectId, ticketId: t.id });
    setEtag(reply, v.etag);
    return { items: v.items };
  });

  api.patch<{ Params: { ticket: string } }>('/tickets/:ticket/settings', async (request, reply) => {
    const t = ticketOf(request.params.ticket);
    if (d.settings.ticketSettingsClosed(t.id)) {
      throw new ApiError('ticket_closed', '종료된 티켓의 설정은 바꿀 수 없습니다.');
    }
    const target: SettingsTarget = { layer: 'ticket', projectId: t.projectId, ticketId: t.id };
    assertIfMatch(request, d.settings.etagOf(target), { etag: d.settings.etagOf(target) });
    const body = parseWith(SettingsPatchRequestSchema, request.body);
    const v = await d.settings.patch(target, body, actor(request));
    setEtag(reply, v.etag);
    return { items: v.items };
  });
}
