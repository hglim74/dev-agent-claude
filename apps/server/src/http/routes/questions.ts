import type { FastifyInstance } from 'fastify';
import { AnswerRequestSchema } from '@devserver/shared';
import type { DialogService } from '../../workflows/dialog-service.js';
import { parseWith } from '../errors.js';
import { adminId, readBody } from './helpers.js';

// 12 6절: 의사결정 질문 답변.

export function registerQuestionRoutes(api: FastifyInstance, dialog: DialogService): void {
  api.get<{ Params: { id: string } }>('/decisions/:id', async (request) =>
    dialog.decision(request.params.id),
  );

  api.post<{ Params: { id: string } }>(
    '/decisions/:id/answer',
    { config: { idempotent: true } },
    async (request, reply) => {
      const { payload, files } = await readBody(request);
      const b = parseWith(AnswerRequestSchema, payload);
      const res = dialog.answer(request.params.id, b, adminId(request), files);
      // 이미 답변된 질문에 온 늦은 답변은 오류가 아니라 200이다(04 5.1절, ERR-DUP-1).
      return reply.code(res.accepted ? 201 : 200).send(res);
    },
  );

  api.post<{ Params: { id: string } }>('/decisions/:id/pause', async (request) =>
    dialog.pauseDecision(request.params.id, adminId(request)),
  );
}
