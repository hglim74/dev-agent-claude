import { and, asc, desc, eq, gt, isNull, lte, sql } from 'drizzle-orm';
import {
  auditLogs,
  events,
  notificationDeliveries,
  notifications,
  pushSubscriptions,
} from '../schema/index.js';
import type { RepoDeps } from './deps.js';

// 07 3.9절: 알림·발송 기록·푸시 구독·SSE 이벤트 버퍼·감사 로그(추가만).

export type NotificationRow = typeof notifications.$inferSelect;
export type DeliveryRow = typeof notificationDeliveries.$inferSelect;
export type EventRow = typeof events.$inferSelect;

export interface CreateNotificationInput {
  event: NotificationRow['event'];
  projectId?: string | null;
  ticketId?: string | null;
  commentId?: string | null;
  title: string;
  /** false = Slack만(stage_progress, resource_*, cleanup_done). */
  inApp?: boolean;
  /** 예: `limit:<id>`, `reminder:<요청 id>`. 같은 키는 한 번만 만든다. */
  dedupeKey: string;
}

export function createNotification(
  deps: RepoDeps,
  input: CreateNotificationInput,
): { notification: NotificationRow; created: boolean } {
  return deps.db.transaction((tx) => {
    const dup = tx
      .select()
      .from(notifications)
      .where(eq(notifications.dedupeKey, input.dedupeKey))
      .get();
    if (dup) return { notification: dup, created: false };
    const notification = tx
      .insert(notifications)
      .values({
        id: deps.ids.next(),
        event: input.event,
        projectId: input.projectId ?? null,
        ticketId: input.ticketId ?? null,
        commentId: input.commentId ?? null,
        title: input.title,
        inApp: input.inApp === false ? 0 : 1,
        dedupeKey: input.dedupeKey,
        createdAt: deps.clock.now(),
      })
      .returning()
      .get();
    return { notification, created: true };
  });
}

export function listNotifications(
  deps: RepoDeps,
  opts: { unreadOnly?: boolean; limit?: number } = {},
) {
  const base = eq(notifications.inApp, 1);
  return deps.db
    .select()
    .from(notifications)
    .where(opts.unreadOnly ? and(base, isNull(notifications.readAt)) : base)
    .orderBy(desc(notifications.createdAt), desc(notifications.id))
    .limit(opts.limit ?? 50)
    .all();
}

export function markNotificationRead(deps: RepoDeps, id: string): boolean {
  return (
    deps.db
      .update(notifications)
      .set({ readAt: deps.clock.now() })
      .where(and(eq(notifications.id, id), isNull(notifications.readAt)))
      .run().changes === 1
  );
}

export function countUnreadNotifications(deps: RepoDeps): number {
  return deps.db
    .select({ c: sql<number>`count(*)` })
    .from(notifications)
    .where(and(eq(notifications.inApp, 1), isNull(notifications.readAt)))
    .get()!.c;
}

// ---- 푸시 구독 ----

export function upsertPushSubscription(
  deps: RepoDeps,
  input: {
    userId: string;
    endpoint: string;
    p256dh: string;
    auth: string;
    deviceLabel?: string | null;
  },
) {
  return deps.db
    .insert(pushSubscriptions)
    .values({
      id: deps.ids.next(),
      userId: input.userId,
      endpoint: input.endpoint,
      p256dh: input.p256dh,
      auth: input.auth,
      deviceLabel: input.deviceLabel ?? null,
      createdAt: deps.clock.now(),
    })
    .onConflictDoUpdate({
      target: pushSubscriptions.endpoint,
      set: {
        userId: input.userId,
        p256dh: input.p256dh,
        auth: input.auth,
        deviceLabel: input.deviceLabel ?? null,
      },
    })
    .returning()
    .get();
}

export function listPushSubscriptions(deps: RepoDeps) {
  return deps.db.select().from(pushSubscriptions).orderBy(asc(pushSubscriptions.createdAt)).all();
}

export function deletePushSubscription(deps: RepoDeps, id: string): boolean {
  return deps.db.delete(pushSubscriptions).where(eq(pushSubscriptions.id, id)).run().changes === 1;
}

// ---- 발송 기록 ----

/** 최초 1회 + 재시도 3회 = 최대 4회(07 3.9절). */
export const MAX_DELIVERY_ATTEMPTS = 4;

export function createDelivery(
  deps: RepoDeps,
  input: {
    notificationId: string;
    channel: DeliveryRow['channel'];
    subscriptionId?: string | null;
  },
): DeliveryRow {
  return deps.db
    .insert(notificationDeliveries)
    .values({
      id: deps.ids.next(),
      notificationId: input.notificationId,
      channel: input.channel,
      subscriptionId: input.subscriptionId ?? null,
      nextAttemptAt: deps.clock.now(),
    })
    .returning()
    .get();
}

export function listDueDeliveries(deps: RepoDeps, limit = 50): DeliveryRow[] {
  return deps.db
    .select()
    .from(notificationDeliveries)
    .where(
      and(
        eq(notificationDeliveries.state, 'pending'),
        lte(notificationDeliveries.nextAttemptAt, deps.clock.now()),
      ),
    )
    .orderBy(asc(notificationDeliveries.nextAttemptAt), asc(notificationDeliveries.id))
    .limit(limit)
    .all();
}

export function markDeliverySent(deps: RepoDeps, id: string): boolean {
  return (
    deps.db
      .update(notificationDeliveries)
      .set({
        state: 'sent',
        attemptCount: sql`${notificationDeliveries.attemptCount} + 1`,
        nextAttemptAt: null,
        lastError: null,
        sentAt: deps.clock.now(),
      })
      .where(and(eq(notificationDeliveries.id, id), eq(notificationDeliveries.state, 'pending')))
      .run().changes === 1
  );
}

/** 시도 실패를 기록한다. 최대 횟수에 닿으면 `failed`, 아니면 `retryAt`에 다시 시도한다. */
export function markDeliveryAttemptFailed(
  deps: RepoDeps,
  id: string,
  error: string,
  retryAt: number,
): DeliveryRow['state'] | undefined {
  return deps.db.transaction((tx) => {
    const cur = tx
      .select()
      .from(notificationDeliveries)
      .where(eq(notificationDeliveries.id, id))
      .get();
    if (!cur || cur.state !== 'pending') return undefined;
    const attempts = cur.attemptCount + 1;
    const state = attempts >= MAX_DELIVERY_ATTEMPTS ? 'failed' : 'pending';
    tx.update(notificationDeliveries)
      .set({
        state,
        attemptCount: attempts,
        lastError: error,
        nextAttemptAt: state === 'pending' ? retryAt : null,
      })
      .where(eq(notificationDeliveries.id, id))
      .run();
    return state;
  });
}

// ---- SSE 재전송 버퍼 ----

export function appendEvent(
  deps: RepoDeps,
  input: { type: string; projectId?: string | null; ticketId?: string | null; payload: unknown },
): EventRow {
  return deps.db
    .insert(events)
    .values({
      type: input.type,
      projectId: input.projectId ?? null,
      ticketId: input.ticketId ?? null,
      payloadJson: JSON.stringify(input.payload),
      createdAt: deps.clock.now(),
    })
    .returning()
    .get();
}

export function listEventsAfter(deps: RepoDeps, lastEventId: number, limit = 1000): EventRow[] {
  return deps.db
    .select()
    .from(events)
    .where(gt(events.id, lastEventId))
    .orderBy(asc(events.id))
    .limit(limit)
    .all();
}

// ---- 감사 로그(수정·삭제 금지 트리거) ----

export interface AppendAuditInput {
  actorType: typeof auditLogs.$inferInsert.actorType;
  actorId?: string | null;
  action: string;
  targetType: string;
  targetId?: string | null;
  projectId?: string | null;
  before?: unknown;
  after?: unknown;
  result: typeof auditLogs.$inferInsert.result;
  ip?: string | null;
}

export function appendAudit(deps: RepoDeps, input: AppendAuditInput): string {
  const id = deps.ids.next();
  deps.db
    .insert(auditLogs)
    .values({
      id,
      actorType: input.actorType,
      actorId: input.actorId ?? null,
      action: input.action,
      targetType: input.targetType,
      targetId: input.targetId ?? null,
      projectId: input.projectId ?? null,
      beforeJson: input.before === undefined ? null : JSON.stringify(input.before),
      afterJson: input.after === undefined ? null : JSON.stringify(input.after),
      result: input.result,
      ip: input.ip ?? null,
      createdAt: deps.clock.now(),
    })
    .run();
  return id;
}

export function listAuditByTarget(deps: RepoDeps, targetType: string, targetId: string) {
  return deps.db
    .select()
    .from(auditLogs)
    .where(and(eq(auditLogs.targetType, targetType), eq(auditLogs.targetId, targetId)))
    .orderBy(asc(auditLogs.createdAt), asc(auditLogs.id))
    .all();
}
