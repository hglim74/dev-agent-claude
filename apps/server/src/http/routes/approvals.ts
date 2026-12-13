import type { FastifyInstance } from 'fastify';
import { ApproveRequestSchema, RejectRequestSchema } from '@devserver/shared';
import type { DialogService } from '../../workflows/dialog-service.js';
import { parseWith } from '../errors.js';
import { adminId, ipOf, readBody } from './helpers.js';

// 12 7절: 승인·반려. 승인은 웹 버튼(이 API)으로만 처리한다(APR-1·2, SEC-27).
// 릴리즈·운영 반영 승인은 `재인증*`이므로 종류를 확인한 뒤 10분 안의 재인증을 요구한다.

export function registerApprovalRoutes(
  api: FastifyInstance,
  dialog: DialogService,
  opts: { clientIpHeader: string; applyReady?: (() => void) | undefined },
): void {
  api.get<{ Params: { ticket: string } }>('/tickets/:ticket/approvals', async (request) => ({
    items: dialog.approvalsOf(request.params.ticket),
  }));

  api.get<{ Params: { id: string } }>('/approvals/:id', async (request) =>
    dialog.approval(request.params.id),
  );

  api.post<{ Params: { id: string } }>(
    '/approvals/:id/approve',
    { config: { idempotent: true } },
    async (request) => {
      const b = parseWith(ApproveRequestSchema, request.body);
      const target = dialog.requireApproval(request.params.id);
      const ip = ipOf(request, opts.clientIpHeader);
      // 21 8.1절: 업데이트 프로세스가 없으면 "반영 승인"을 받지 않는다.
      if (target.kind === 'apply') opts.applyReady?.();
      if (target.kind !== 'spec') api.authz?.service.assertReauth(request.authSession, request, ip);
      const res = dialog.approve(request.params.id, b, adminId(request));
      api.authz?.service.audit('approval.approve', 'success', {
        userId: request.userId,
        ip,
        targetType: 'approval',
        targetId: target.id,
        after: { kind: target.kind, ticketId: target.ticketId, commitSha: target.commitSha },
      });
      return res;
    },
  );

  api.post<{ Params: { id: string } }>(
    '/approvals/:id/reject',
    { config: { idempotent: true } },
    async (request) => {
      const { payload, files } = await readBody(request);
      const b = parseWith(RejectRequestSchema, payload);
      const target = dialog.requireApproval(request.params.id);
      const res = dialog.reject(request.params.id, b, adminId(request), files);
      api.authz?.service.audit('approval.reject', 'success', {
        userId: request.userId,
        ip: ipOf(request, opts.clientIpHeader),
        targetType: 'approval',
        targetId: target.id,
        after: { kind: target.kind, ticketId: target.ticketId },
      });
      return res;
    },
  );
}
