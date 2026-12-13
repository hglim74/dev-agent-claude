import type { FastifyInstance } from 'fastify';
import {
  DirectoriesQuerySchema,
  ImportDetectRequestSchema,
  ImportStartRequestSchema,
} from '@devserver/shared';
import type { ImportService } from '../../workflows/import.js';
import type { ProjectService } from '../../workflows/project-service.js';
import { parseWith } from '../errors.js';
import { analyzeMigration } from '../../engine/migration-plan.js';
import { adminId, created, ipOf } from './helpers.js';

// 12 4.3절: 기존 프로젝트 import API. 4~5단계(보완·완료)와 취소는 마법사 경로(onboarding.ts)가 모드에 따라 나눈다.

export function registerImportRoutes(
  api: FastifyInstance,
  svc: ImportService,
  projects: ProjectService,
  opts: { clientIpHeader: string },
): void {
  api.get('/system/directories', async (request) => {
    const q = parseWith(DirectoriesQuerySchema, request.query);
    return svc.directories(q.path);
  });

  api.post('/import/detect', async (request) => {
    const body = parseWith(ImportDetectRequestSchema, request.body);
    return svc.detect(body.path);
  });

  api.post('/import', { config: { idempotent: true } }, async (request, reply) => {
    const body = parseWith(ImportStartRequestSchema, request.body);
    const r = await svc.start(body, {
      userId: adminId(request),
      ip: ipOf(request, opts.clientIpHeader),
    });
    return created(reply, {
      project: projects.toDto(r.project),
      setupTicket: r.setupTicket,
      steps: r.steps,
    });
  });

  api.post<{ Params: { project: string } }>(
    '/projects/:project/wizard/claude-md/draft',
    { config: { idempotent: true } },
    async (request, reply) => {
      const r = await svc.draftClaudeMd(request.params.project);
      return reply.code(r.status).send(r.step);
    },
  );

  // 15 9.3절: 기존 스크립트 방식의 남은 작업(plan.md·spec-plan.md·task/)을 티켓으로 옮길 제안. 읽기 전용.
  api.get<{ Params: { project: string } }>(
    '/projects/:project/migration/proposal',
    async (request) => {
      const p = projects.get(request.params.project);
      return analyzeMigration(p.folderPath);
    },
  );
}
