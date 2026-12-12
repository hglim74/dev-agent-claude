import type { FastifyInstance } from 'fastify';
import { PutSecretRequestSchema } from '@devserver/shared';
import type { ProjectService } from '../../workflows/project-service.js';
import type { SecretService } from '../../workflows/secret-service.js';
import { validationFailed } from '../errors.js';
import { adminId, ipOf, readBody, reauthChecker } from './helpers.js';

// 12 4.4절: 비밀정보 목록·등록·삭제. 응답에 원문을 담지 않는다(SEC-31).

export function registerSecretRoutes(
  api: FastifyInstance,
  d: { secrets: SecretService; projects: ProjectService; clientIpHeader: string },
): void {
  api.get('/secrets', async () => ({ items: d.secrets.listGlobal() }));

  api.get<{ Params: { project: string } }>('/projects/:project/secrets', async (request) => ({
    items: d.secrets.listProject(d.projects.resolve(request.params.project)),
  }));

  api.put<{ Params: { project: string; name: string } }>(
    '/projects/:project/secrets/:name',
    async (request, reply) => {
      const project = d.projects.resolve(request.params.project);
      d.secrets.assertName(request.params.name);
      reauthChecker(api, request, d.clientIpHeader)();
      const { payload, files } = await readBody(request);
      let input: Buffer | string;
      const file = files[0];
      if (file) input = file.data;
      else {
        const parsed = PutSecretRequestSchema.safeParse(payload);
        if (!parsed.success) {
          throw validationFailed([
            { path: 'value', message: 'value(문자열) 또는 파일이 필요합니다' },
          ]);
        }
        input = parsed.data.value;
      }
      d.secrets.put(project, request.params.name, input, {
        userId: adminId(request),
        ip: ipOf(request, d.clientIpHeader),
      });
      return reply.code(204).send();
    },
  );

  api.delete<{ Params: { project: string; name: string } }>(
    '/projects/:project/secrets/:name',
    async (request, reply) => {
      const project = d.projects.resolve(request.params.project);
      reauthChecker(api, request, d.clientIpHeader)();
      d.secrets.delete(project, request.params.name, {
        userId: adminId(request),
        ip: ipOf(request, d.clientIpHeader),
      });
      return reply.code(204).send();
    },
  );
}
