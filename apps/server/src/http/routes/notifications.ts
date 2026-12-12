import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { isAllowedPushEndpoint } from '../../adapters/notify/types.js';
import {
  countUnreadNotifications,
  deletePushSubscription,
  getNotification,
  getPushSubscription,
  getTicket,
  listDeliveriesPage,
  listNotificationsPage,
  listPushSubscriptions,
  markNotificationRead,
  markNotificationsReadUpTo,
  upsertPushSubscription,
  type NotificationRow,
  type RepoDeps,
} from '../../db/repos/index.js';
import { linkFor } from '../../notify/compose.js';
import { ApiError, notFound, parseWith } from '../errors.js';
import { buildPage, cursorFingerprint, decodeCursor, parsePageQuery } from '../pagination.js';
import { adminId } from './helpers.js';

// 12 11.2절: 알림·발송 로그·푸시 구독(관리자). Slack 쪽 엔드포인트는 없다(X10, SEC-15).

const SubscribeSchema = z.object({
  endpoint: z.string().min(1).max(2048),
  keys: z.object({ p256dh: z.string().min(1).max(256), auth: z.string().min(1).max(256) }),
  deviceLabel: z.string().min(1).max(100).nullish(),
});
const ReadAllSchema = z.object({ upToId: z.string().min(1).max(64) });
const DeliveryQuerySchema = z.object({
  state: z.enum(['pending', 'sent', 'failed']).optional(),
});

export interface NotificationRouteDeps {
  repo: RepoDeps;
  vapidPublicKey: string | null;
}

export function toNotificationDto(repo: RepoDeps, n: NotificationRow) {
  const ticket = n.ticketId ? getTicket(repo, n.ticketId) : undefined;
  return {
    id: n.id,
    event: n.event,
    projectId: n.projectId ?? ticket?.projectId ?? null,
    ticketId: n.ticketId,
    ticketKey: ticket?.key ?? null,
    commentId: n.commentId,
    title: n.title,
    link: linkFor({ event: n.event, ticketKey: ticket?.key ?? null, commentId: n.commentId }),
    readAt: n.readAt,
    createdAt: n.createdAt,
  };
}

export function registerNotificationRoutes(api: FastifyInstance, d: NotificationRouteDeps): void {
  const { repo } = d;

  api.get('/notifications', async (request) => {
    adminId(request);
    const q = request.query as { unreadOnly?: string };
    const unreadOnly = q.unreadOnly === 'true' || q.unreadOnly === '1';
    const page = parsePageQuery(request.query);
    const fp = cursorFingerprint({ list: 'notifications', unreadOnly });
    const before = page.cursor ? decodeCursor(page.cursor, fp) : undefined;
    const rows = listNotificationsPage(repo, {
      unreadOnly,
      ...(before ? { before: { createdAt: Number(before.sort), id: before.id } } : {}),
      limit: page.limit + 1,
    });
    const p = buildPage(rows, page.limit, fp, (r) => ({ sort: r.createdAt, id: r.id }));
    return {
      items: p.items.map((n) => toNotificationDto(repo, n)),
      nextCursor: p.nextCursor,
      unreadCount: countUnreadNotifications(repo),
    };
  });

  api.post<{ Params: { id: string } }>('/notifications/:id/read', async (request, reply) => {
    adminId(request);
    const n = getNotification(repo, request.params.id);
    if (!n || n.inApp !== 1) throw notFound('알림을 찾을 수 없습니다.');
    markNotificationRead(repo, n.id);
    return reply.code(204).send();
  });

  api.post('/notifications/read-all', async (request, reply) => {
    adminId(request);
    const b = parseWith(ReadAllSchema, request.body);
    markNotificationsReadUpTo(repo, b.upToId);
    return reply.code(204).send();
  });

  api.get('/notification-deliveries', async (request) => {
    adminId(request);
    const { state } = parseWith(DeliveryQuerySchema, {
      state: (request.query as { state?: string }).state,
    });
    const page = parsePageQuery(request.query);
    const fp = cursorFingerprint({ list: 'deliveries', state });
    const before = page.cursor ? decodeCursor(page.cursor, fp) : undefined;
    const rows = listDeliveriesPage(repo, {
      ...(state ? { states: [state] } : {}),
      ...(before ? { before: { createdAt: Number(before.sort), id: before.id } } : {}),
      limit: page.limit + 1,
    });
    const p = buildPage(rows, page.limit, fp, (r) => ({ sort: r.createdAt, id: r.id }));
    return {
      items: p.items.map((r) => ({
        id: r.id,
        notificationId: r.notificationId,
        channel: r.channel,
        state: r.state,
        attemptCount: r.attemptCount,
        lastError: r.lastError,
        sentAt: r.sentAt,
      })),
      nextCursor: p.nextCursor,
    };
  });

  api.get('/push/public-key', async (request) => {
    adminId(request);
    if (!d.vapidPublicKey) throw new ApiError('unavailable', '웹 푸시가 설정되지 않았습니다.');
    return { publicKey: d.vapidPublicKey };
  });

  api.get('/push/subscriptions', async (request) => {
    adminId(request);
    return {
      items: listPushSubscriptions(repo).map((s) => ({
        id: s.id,
        deviceLabel: s.deviceLabel,
        createdAt: s.createdAt,
        lastSuccessAt: s.lastSuccessAt,
      })),
    };
  });

  api.post('/push/subscriptions', async (request, reply) => {
    const userId = adminId(request);
    const b = parseWith(SubscribeSchema, request.body);
    // SEC-15 ①: 허용 호스트의 https 주소만 받는다.
    if (!isAllowedPushEndpoint(b.endpoint)) {
      throw new ApiError('push_endpoint_denied', '허용되지 않은 푸시 주소입니다.', {
        details: [{ path: 'endpoint', message: '허용된 푸시 서비스의 https 주소여야 합니다.' }],
      });
    }
    const existed = listPushSubscriptions(repo).some((s) => s.endpoint === b.endpoint);
    const row = upsertPushSubscription(repo, {
      userId,
      endpoint: b.endpoint,
      p256dh: b.keys.p256dh,
      auth: b.keys.auth,
      deviceLabel: b.deviceLabel ?? null,
    });
    return reply.code(existed ? 200 : 201).send({
      id: row.id,
      deviceLabel: row.deviceLabel,
      createdAt: row.createdAt,
      lastSuccessAt: row.lastSuccessAt,
    });
  });

  api.delete<{ Params: { id: string } }>('/push/subscriptions/:id', async (request, reply) => {
    adminId(request);
    if (!getPushSubscription(repo, request.params.id)) throw notFound('구독을 찾을 수 없습니다.');
    deletePushSubscription(repo, request.params.id);
    return reply.code(204).send();
  });
}
