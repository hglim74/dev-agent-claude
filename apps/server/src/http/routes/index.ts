import multipart from '@fastify/multipart';
import type { FastifyInstance } from 'fastify';
import type { Milestone } from '@devserver/shared';
import type { RepoDeps } from '../../db/repos/deps.js';
import type { EventBus } from '../../events/bus.js';
import { DialogService } from '../../workflows/dialog-service.js';
import {
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENTS_PER_TARGET,
} from '../../workflows/attachment-store.js';
import { TicketService } from '../../workflows/ticket-service.js';
import { registerApprovalRoutes } from './approvals.js';
import { registerAttachmentRoutes } from './attachments.js';
import { registerCommentRoutes } from './comments.js';
import { registerQuestionRoutes } from './questions.js';
import { registerTicketRoutes } from './tickets.js';

export interface TicketApiDeps {
  repo: RepoDeps;
  bus: EventBus;
  dataRoot: string;
  clientIpHeader: string;
  milestone?: Milestone;
}

export interface TicketApi {
  tickets: TicketService;
  dialog: DialogService;
}

/** 12 5~7절 엔드포인트(티켓·코멘트·질문·승인·첨부)를 `/api/v1` 아래에 등록한다. */
export async function registerTicketApi(
  api: FastifyInstance,
  d: TicketApiDeps,
): Promise<TicketApi> {
  await api.register(multipart, {
    limits: {
      fileSize: MAX_ATTACHMENT_BYTES,
      files: MAX_ATTACHMENTS_PER_TARGET,
      fields: 8,
      parts: MAX_ATTACHMENTS_PER_TARGET + 8,
      fieldSize: 1024 * 1024,
    },
  });
  const tickets = new TicketService({
    repo: d.repo,
    bus: d.bus,
    dataRoot: d.dataRoot,
    ...(d.milestone ? { milestone: d.milestone } : {}),
  });
  const dialog = new DialogService(tickets);
  registerTicketRoutes(api, tickets);
  registerCommentRoutes(api, dialog);
  registerQuestionRoutes(api, dialog);
  registerApprovalRoutes(api, dialog, { clientIpHeader: d.clientIpHeader });
  registerAttachmentRoutes(api, dialog);
  return { tickets, dialog };
}
