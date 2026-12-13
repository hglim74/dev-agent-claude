import {
  and,
  desc,
  eq,
  gte,
  inArray,
  isNotNull,
  isNull,
  like,
  lte,
  notInArray,
  sql,
} from 'drizzle-orm';
import type { TicketRow } from './tickets.js';
import { incidents, notifications, selfUpdates, tickets } from '../schema/index.js';
import type { RepoDeps } from './deps.js';
import type { IncidentRow } from './housekeeping.js';

// 07 3.11절·21 4절: 자가 장애 티켓·incidents 조회. 생성·병합 판정에 필요한 집계만 둔다.

const isIncidentTicket = and(eq(tickets.type, 'issue'), eq(tickets.origin, 'system'));

/** 같은 지문의 가장 최근 자가 장애 티켓 */
export function findLatestIncidentTicket(
  deps: RepoDeps,
  fingerprint: string,
): TicketRow | undefined {
  return deps.db
    .select()
    .from(tickets)
    .where(and(isIncidentTicket, eq(tickets.fingerprint, fingerprint)))
    .orderBy(desc(tickets.createdAt), desc(tickets.id))
    .limit(1)
    .get();
}

/** `since` 이후 만든 자가 장애 티켓 수(전체) */
export function countIncidentTicketsSince(deps: RepoDeps, since: number): number {
  return (
    deps.db
      .select({ n: sql<number>`count(*)` })
      .from(tickets)
      .where(and(isIncidentTicket, gte(tickets.createdAt, since)))
      .get()?.n ?? 0
  );
}

/** 미종료 자가 장애 티켓 수 */
export function countOpenIncidentTickets(deps: RepoDeps): number {
  return (
    deps.db
      .select({ n: sql<number>`count(*)` })
      .from(tickets)
      .where(and(isIncidentTicket, notInArray(tickets.status, ['done', 'canceled'])))
      .get()?.n ?? 0
  );
}

/** 같은 지문의 `since` 이후 발생 횟수(병합·보류·기록 포함) */
export function countIncidentsSince(deps: RepoDeps, fingerprint: string, since: number): number {
  return (
    deps.db
      .select({ n: sql<number>`count(*)` })
      .from(incidents)
      .where(and(eq(incidents.fingerprint, fingerprint), gte(incidents.occurredAt, since)))
      .get()?.n ?? 0
  );
}

export function countSuppressedSince(deps: RepoDeps, since: number): number {
  return (
    deps.db
      .select({ n: sql<number>`count(*)` })
      .from(incidents)
      .where(and(eq(incidents.disposition, 'suppressed'), gte(incidents.occurredAt, since)))
      .get()?.n ?? 0
  );
}

/** 접두어가 같은 `dedupeKey`를 가진 가장 최근 알림의 시각 */
export function latestNotificationAt(deps: RepoDeps, dedupePrefix: string): number | null {
  const r = deps.db
    .select({ at: notifications.createdAt })
    .from(notifications)
    .where(like(notifications.dedupeKey, `${dedupePrefix}%`))
    .orderBy(desc(notifications.createdAt))
    .limit(1)
    .get();
  return r?.at ?? null;
}

/** 이 티켓의 수정이 운영에 반영된 시각(가장 최근 `applied`) */
export function lastAppliedAt(deps: RepoDeps, ticketId: string): number | null {
  const r = deps.db
    .select({ at: selfUpdates.endedAt })
    .from(selfUpdates)
    .where(and(eq(selfUpdates.ticketId, ticketId), eq(selfUpdates.result, 'applied')))
    .orderBy(desc(selfUpdates.endedAt))
    .limit(1)
    .get();
  return r?.at ?? null;
}

/** 재알림 시각이 된 미확인 자가 장애 티켓 */
export function listRealertDue(deps: RepoDeps, now: number): TicketRow[] {
  return deps.db
    .select()
    .from(tickets)
    .where(
      and(
        isIncidentTicket,
        isNull(tickets.ackedAt),
        isNotNull(tickets.nextRealertAt),
        lte(tickets.nextRealertAt, now),
        notInArray(tickets.status, ['done', 'canceled']),
      ),
    )
    .all();
}

/** run 15회 상한에 도달했으나 아직 멈추지 않은 자가 장애 티켓 */
export function listRunLimitReached(deps: RepoDeps, limit: number): TicketRow[] {
  return deps.db
    .select()
    .from(tickets)
    .where(
      and(
        isIncidentTicket,
        gte(tickets.incidentRunCount, limit),
        notInArray(tickets.status, ['done', 'canceled']),
        eq(tickets.waitingFor, 'none'),
      ),
    )
    .all();
}

export interface IncidentQuery {
  disposition?: IncidentRow['disposition'] | undefined;
  detector?: IncidentRow['detector'] | undefined;
  fingerprint?: string | undefined;
  ticketId?: string | undefined;
  from?: number | undefined;
  to?: number | undefined;
}

/** 최신순. 커서는 호출자가 `(occurredAt, id)`로 자른다. */
export function queryIncidents(deps: RepoDeps, q: IncidentQuery, max = 5000): IncidentRow[] {
  const conds = [
    q.disposition ? eq(incidents.disposition, q.disposition) : undefined,
    q.detector ? eq(incidents.detector, q.detector) : undefined,
    q.fingerprint ? eq(incidents.fingerprint, q.fingerprint) : undefined,
    q.ticketId ? eq(incidents.ticketId, q.ticketId) : undefined,
    q.from !== undefined ? gte(incidents.occurredAt, q.from) : undefined,
    q.to !== undefined ? lte(incidents.occurredAt, q.to) : undefined,
  ].filter((c) => c !== undefined);
  return deps.db
    .select()
    .from(incidents)
    .where(conds.length > 0 ? and(...conds) : undefined)
    .orderBy(desc(incidents.occurredAt), desc(incidents.id))
    .limit(max)
    .all();
}

/** 등급별 미종료 자가 장애 티켓 수 */
export function countOpenIncidentsByGrade(deps: RepoDeps): Record<string, number> {
  const rows = deps.db
    .select({ g: tickets.grade, n: sql<number>`count(*)` })
    .from(tickets)
    .where(and(isIncidentTicket, notInArray(tickets.status, ['done', 'canceled'])))
    .groupBy(tickets.grade)
    .all();
  const out: Record<string, number> = { critical: 0, high: 0, medium: 0, low: 0 };
  for (const r of rows) if (r.g) out[r.g] = r.n;
  return out;
}

export function countApprovalWaiting(deps: RepoDeps): number {
  return (
    deps.db
      .select({ n: sql<number>`count(*)` })
      .from(tickets)
      .where(and(isIncidentTicket, eq(tickets.applyState, 'approval_waiting')))
      .get()?.n ?? 0
  );
}

export function listIncidentTicketsByIds(deps: RepoDeps, ids: string[]): TicketRow[] {
  if (ids.length === 0) return [];
  return deps.db.select().from(tickets).where(inArray(tickets.id, ids)).all();
}

// ---- 운영 반영(21 7절) ----

/** `done`(완료)인데 아직 반영 판정을 시작하지 않은 자가 장애 티켓(오래된 순) */
export function listAwaitingApplyEvaluation(deps: RepoDeps, limit = 5): TicketRow[] {
  return deps.db
    .select()
    .from(tickets)
    .where(
      and(
        isIncidentTicket,
        eq(tickets.status, 'done'),
        eq(tickets.resolution, 'completed'),
        isNull(tickets.applyState),
      ),
    )
    .orderBy(tickets.updatedAt, tickets.id)
    .limit(limit)
    .all();
}

export function listByApplyState(
  deps: RepoDeps,
  states: NonNullable<TicketRow['applyState']>[],
): TicketRow[] {
  return deps.db
    .select()
    .from(tickets)
    .where(and(isIncidentTicket, inArray(tickets.applyState, states)))
    .orderBy(tickets.updatedAt, tickets.id)
    .all();
}

/** 같은 지문에 자동 반영 금지 표시(롤백 이력)가 있는가 */
export function isFingerprintAutoApplyBlocked(deps: RepoDeps, fingerprint: string): boolean {
  const n =
    deps.db
      .select({ n: sql<number>`count(*)` })
      .from(tickets)
      .where(
        and(
          isIncidentTicket,
          eq(tickets.fingerprint, fingerprint),
          eq(tickets.autoApplyBlocked, 1),
        ),
      )
      .get()?.n ?? 0;
  return n > 0;
}
