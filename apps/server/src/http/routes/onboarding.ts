import type { FastifyInstance } from 'fastify';
import {
  OnboardingBasicRequestSchema,
  WIZARD_STEP_KEYS,
  WizardCancelRequestSchema,
  WizardPreviewQuerySchema,
  WizardRunBodySchema,
  type WizardStepKey,
} from '@devserver/shared';
import type { OnboardingService } from '../../workflows/onboarding.js';
import type { ProjectService } from '../../workflows/project-service.js';
import { created } from './helpers.js';
import { parseWith, validationFailed } from '../errors.js';
import { adminId, ipOf, reauthChecker } from './helpers.js';

// 12 4.2절: 온보딩 마법사 API.

export function registerOnboardingRoutes(
  api: FastifyInstance,
  svc: OnboardingService,
  projects: ProjectService,
  opts: { clientIpHeader: string },
): void {
  const actor = (request: Parameters<typeof adminId>[0]) => ({
    userId: adminId(request),
    ip: ipOf(request, opts.clientIpHeader),
  });
  const stepKey = (v: string): WizardStepKey => {
    if (!(WIZARD_STEP_KEYS as readonly string[]).includes(v)) {
      throw validationFailed([{ path: 'stepKey', message: '알 수 없는 단계입니다.' }]);
    }
    return v as WizardStepKey;
  };

  api.post('/onboarding', { config: { idempotent: true } }, async (request, reply) => {
    const body = parseWith(OnboardingBasicRequestSchema, request.body);
    const r = await svc.start(body, actor(request));
    return created(reply, {
      project: projects.toDto(r.project),
      setupTicket: r.setupTicket,
      steps: r.steps,
    });
  });

  api.get<{ Params: { project: string } }>('/projects/:project/wizard', async (request) =>
    svc.get(request.params.project),
  );

  api.get<{ Params: { project: string } }>('/projects/:project/wizard/preview', async (request) => {
    const q = parseWith(WizardPreviewQuerySchema, request.query);
    return svc.preview(request.params.project, q);
  });

  api.post<{ Params: { project: string; stepKey: string } }>(
    '/projects/:project/wizard/steps/:stepKey/run',
    { config: { idempotent: true } },
    async (request, reply) => {
      const body = parseWith(WizardRunBodySchema, request.body ?? {});
      const r = await svc.run(
        request.params.project,
        stepKey(request.params.stepKey),
        body.input,
        actor(request),
      );
      return reply.code(r.status).send(r.step);
    },
  );

  api.post<{ Params: { project: string; stepKey: string } }>(
    '/projects/:project/wizard/steps/:stepKey/skip',
    async (request) => svc.skip(request.params.project, stepKey(request.params.stepKey)),
  );

  api.post<{ Params: { project: string } }>(
    '/projects/:project/wizard/finish',
    { config: { idempotent: true } },
    async (request) => projects.toDto(await svc.finish(request.params.project, actor(request))),
  );

  api.get<{ Params: { project: string } }>(
    '/projects/:project/wizard/cancel-preview',
    async (request) => svc.cancelPreview(request.params.project),
  );

  api.post<{ Params: { project: string } }>(
    '/projects/:project/wizard/cancel',
    { config: { idempotent: true } },
    async (request) => {
      const b = parseWith(WizardCancelRequestSchema, request.body ?? {});
      return svc.cancel(request.params.project, b, actor(request), {
        assertReauth: reauthChecker(api, request, opts.clientIpHeader),
      });
    },
  );
}
