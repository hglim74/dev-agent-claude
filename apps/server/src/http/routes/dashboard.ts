import type { FastifyInstance } from 'fastify';
import { findProjectBySlug, getProject, type RepoDeps } from '../../db/repos/index.js';
import {
  buildDashboard,
  type ResourceViewProvider,
  buildInbox,
} from '../../workflows/ops-views.js';
import { notFound } from '../errors.js';
import { adminId } from './helpers.js';

// 12 11.3절: `GET /dashboard?projectId`(04 9절)와 `GET /inbox`(04 10절).

export function registerDashboardRoutes(
  api: FastifyInstance,
  d: { repo: RepoDeps; resources?: ResourceViewProvider | null },
): void {
  api.get('/dashboard', async (request) => {
    adminId(request);
    const ref = (request.query as { projectId?: string }).projectId;
    let projectId: string | undefined;
    if (ref) {
      const p = getProject(d.repo, ref) ?? findProjectBySlug(d.repo, ref);
      if (!p) throw notFound();
      projectId = p.id;
    }
    return buildDashboard({ repo: d.repo, resources: d.resources ?? null }, projectId);
  });

  api.get('/inbox', async (request) => {
    adminId(request);
    return buildInbox(d.repo);
  });
}
