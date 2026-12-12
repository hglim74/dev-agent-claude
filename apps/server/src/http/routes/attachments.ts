import fs from 'node:fs';
import type { FastifyInstance } from 'fastify';
import type { DialogService } from '../../workflows/dialog-service.js';
import { adminId, contentDisposition, created, readBody } from './helpers.js';

// 12 5.2절: 설명 첨부 업로드·내려받기·삭제.

export function registerAttachmentRoutes(api: FastifyInstance, dialog: DialogService): void {
  api.post<{ Params: { ticket: string } }>(
    '/tickets/:ticket/attachments',
    { config: { idempotent: true } },
    async (request, reply) => {
      const { files } = await readBody(request);
      return created(reply, {
        items: dialog.addDescriptionAttachments(request.params.ticket, files, adminId(request)),
      });
    },
  );

  api.get<{ Params: { id: string } }>('/attachments/:id/content', async (request, reply) => {
    const f = dialog.attachmentContent(request.params.id);
    void reply
      .header('Content-Type', f.inline ? f.mimeType : 'application/octet-stream')
      .header(
        'Content-Disposition',
        contentDisposition(f.inline ? 'inline' : 'attachment', f.fileName),
      )
      .header('Content-Length', String(fs.statSync(f.abs).size))
      .header('X-Content-Type-Options', 'nosniff');
    return reply.send(fs.createReadStream(f.abs));
  });

  api.delete<{ Params: { id: string } }>('/attachments/:id', async (request, reply) => {
    dialog.deleteAttachment(request.params.id);
    return reply.code(204).send();
  });
}
