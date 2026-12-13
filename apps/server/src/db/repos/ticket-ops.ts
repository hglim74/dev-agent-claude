import { and, asc, desc, eq, inArray, ne, or, sql, type SQL } from 'drizzle-orm';
import type { TicketStatus } from '@devserver/shared';
import { jobs, planItems, plans, ticketLabels, ticketRelations, tickets } from '../schema/index.js';
import type { RepoDeps } from './deps.js';
import type { TicketRow } from './tickets.js';

// 07 3.3절·12 5절: 티켓 라벨·관계·필드 변경·목록 조회(필터·검색·정렬·커서).

// ---- 라벨 ----

export function getLabels(deps: RepoDeps, ticketId: string): string[] {
  return deps.db
    .select({ label: ticketLabels.label })
    .from(ticketLabels)
    .where(eq(ticketLabels.ticketId, ticketId))
    .orderBy(asc(ticketLabels.label))
    .all()
    .map((r) => r.label);
}

export function getLabelsFor(deps: RepoDeps, ticketIds: string[]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  if (ticketIds.length === 0) return out;
  const rows = deps.db
    .select()
    .from(ticketLabels)
    .where(inArray(ticketLabels.ticketId, ticketIds))
    .orderBy(asc(ticketLabels.label))
    .all();
  for (const r of rows) {
    const a = out.get(r.ticketId) ?? [];
    a.push(r.label);
    out.set(r.ticketId, a);
  }
  return out;
}

export function setLabels(deps: RepoDeps, ticketId: string, labels: string[]): void {
  deps.db.delete(ticketLabels).where(eq(ticketLabels.ticketId, ticketId)).run();
  for (const label of new Set(labels)) {
    deps.db.insert(ticketLabels).values({ ticketId, label }).run();
  }
}

export function listLabelsInProject(deps: RepoDeps, projectId: string): string[] {
  return deps.db
    .selectDistinct({ label: ticketLabels.label })
    .from(ticketLabels)
    .innerJoin(tickets, eq(tickets.id, ticketLabels.ticketId))
    .where(eq(tickets.projectId, projectId))
    .orderBy(asc(ticketLabels.label))
    .all()
    .map((r) => r.label);
}

// ---- 관계 ----

export type RelationKind = 'depends_on' | 'relates';

/** `relates`는 방향이 없어 `from < to`로 1행만 저장한다. */
export function addRelation(deps: RepoDeps, a: string, b: string, kind: RelationKind): boolean {
  const [from, to] = kind === 'relates' && a > b ? [b, a] : [a, b];
  return (
    deps.db
      .insert(ticketRelations)
      .values({ fromTicketId: from, toTicketId: to, kind, createdAt: deps.clock.now() })
      .onConflictDoNothing()
      .run().changes === 1
  );
}

export function removeRelation(deps: RepoDeps, a: string, b: string, kind: RelationKind): boolean {
  const [from, to] = kind === 'relates' && a > b ? [b, a] : [a, b];
  return (
    deps.db
      .delete(ticketRelations)
      .where(
        and(
          eq(ticketRelations.fromTicketId, from),
          eq(ticketRelations.toTicketId, to),
          eq(ticketRelations.kind, kind),
        ),
      )
      .run().changes === 1
  );
}

/** `ticketId`가 의존하는 티켓들 */
export function listDependencies(deps: RepoDeps, ticketId: string): TicketRow[] {
  return deps.db
    .select({ t: tickets })
    .from(ticketRelations)
    .innerJoin(tickets, eq(tickets.id, ticketRelations.toTicketId))
    .where(and(eq(ticketRelations.fromTicketId, ticketId), eq(ticketRelations.kind, 'depends_on')))
    .orderBy(asc(tickets.number))
    .all()
    .map((r) => r.t);
}

/** `ticketId`에 의존하는 티켓들(후행) */
export function listDependents(deps: RepoDeps, ticketId: string): TicketRow[] {
  return deps.db
    .select({ t: tickets })
    .from(ticketRelations)
    .innerJoin(tickets, eq(tickets.id, ticketRelations.fromTicketId))
    .where(and(eq(ticketRelations.toTicketId, ticketId), eq(ticketRelations.kind, 'depends_on')))
    .orderBy(asc(tickets.number))
    .all()
    .map((r) => r.t);
}

export function listRelated(deps: RepoDeps, ticketId: string): TicketRow[] {
  const rows = deps.db
    .select()
    .from(ticketRelations)
    .where(
      and(
        eq(ticketRelations.kind, 'relates'),
        or(eq(ticketRelations.fromTicketId, ticketId), eq(ticketRelations.toTicketId, ticketId)),
      ),
    )
    .all();
  const ids = rows.map((r) => (r.fromTicketId === ticketId ? r.toTicketId : r.fromTicketId));
  if (ids.length === 0) return [];
  return deps.db
    .select()
    .from(tickets)
    .where(inArray(tickets.id, ids))
    .orderBy(asc(tickets.number))
    .all();
}

export function countDependencies(deps: RepoDeps, ticketId: string): number {
  return (
    deps.db
      .select({ n: sql<number>`count(*)` })
      .from(ticketRelations)
      .where(
        and(eq(ticketRelations.fromTicketId, ticketId), eq(ticketRelations.kind, 'depends_on')),
      )
      .get()?.n ?? 0
  );
}

/**
 * `from`이 `to`에 의존하게 하면 순환이 생기는가. 생기면 `to → … → from` 경로(티켓 ID 목록)를 돌려 준다.
 * (이미 `to`가 `from`에 (간접) 의존하는 경우)
 */
export function findDependencyPath(deps: RepoDeps, to: string, from: string): string[] | null {
  const visited = new Set<string>();
  const stack: string[][] = [[to]];
  while (stack.length > 0) {
    const path = stack.pop()!;
    const cur = path[path.length - 1]!;
    if (cur === from) return path;
    if (visited.has(cur)) continue;
    visited.add(cur);
    for (const d of listDependencies(deps, cur)) stack.push([...path, d.id]);
  }
  return null;
}

// ---- 필드 변경 ----

export interface TicketPatch {
  revertOfSha?: string | null;
  title?: string;
  description?: string;
  priority?: TicketRow['priority'];
  stopAfterPlan?: number;
  alwaysApproveSpec?: number;
  persona?: TicketRow['persona'];
  changeFilesJson?: string | null;
  status?: TicketRow['status'];
  waitingFor?: TicketRow['waitingFor'];
  holdReason?: TicketRow['holdReason'];
  waitingSinceAt?: number | null;
  resolution?: TicketRow['resolution'];
  completedAt?: number | null;
  planOrder?: number | null;
  applyState?: TicketRow['applyState'];
  specRejected?: number;
  requestChangedAt?: number | null;
  stepsSinceConfirm?: number;
  ackedAt?: number | null;
  autoFixCount?: number;
  grade?: TicketRow['grade'];
  serverGrade?: TicketRow['serverGrade'];
  severity?: TicketRow['severity'];
  autoApplyBlocked?: number;
  incidentRunCount?: number;
  realertCount?: number;
  nextRealertAt?: number | null;
  ackedBy?: string | null;
}

/** `updatedAt`은 항상 직전 값보다 크게 기록한다(12 1.5절). */
export function updateTicket(deps: RepoDeps, id: string, patch: TicketPatch): TicketRow {
  const cur = deps.db.select().from(tickets).where(eq(tickets.id, id)).get();
  if (!cur) throw new Error(`티켓을 찾을 수 없습니다: ${id}`);
  const now = deps.clock.now();
  const updatedAt = now <= cur.updatedAt ? cur.updatedAt + 1 : now;
  return deps.db
    .update(tickets)
    .set({ ...patch, updatedAt })
    .where(eq(tickets.id, id))
    .returning()
    .get();
}

// ---- 하위 티켓 집계 ----

export function subtaskProgress(
  deps: RepoDeps,
  parentIds: string[],
): Map<string, { done: number; total: number }> {
  const out = new Map<string, { done: number; total: number }>();
  if (parentIds.length === 0) return out;
  const rows = deps.db
    .select({
      parentId: tickets.parentId,
      total: sql<number>`count(*)`,
      done: sql<number>`sum(CASE WHEN ${tickets.status} = 'done' THEN 1 ELSE 0 END)`,
    })
    .from(tickets)
    .where(and(inArray(tickets.parentId, parentIds), ne(tickets.status, 'canceled')))
    .groupBy(tickets.parentId)
    .all();
  for (const r of rows) if (r.parentId) out.set(r.parentId, { done: r.done, total: r.total });
  return out;
}

// ---- 목록 조회 ----

export interface TicketFilter {
  projectId?: string[];
  type?: string[];
  status?: string[];
  priority?: string[];
  waitingFor?: string[];
  holdReason?: string[];
  persona?: string[];
  origin?: string[];
  grade?: string[];
  applyState?: string[];
  label?: string[];
  createdFrom?: number;
  createdTo?: number;
  updatedFrom?: number;
  updatedTo?: number;
  quick?: 'mine' | 'running' | 'open';
  q?: string;
  includeSubtasks?: boolean;
  includeSetup?: boolean;
  /** 이 상위 티켓의 하위만 */
  parentId?: string;
  /** 종료 상태 중 이 시각 이후에 끝난 것만(칸반의 최근 14일) */
  terminalSince?: number;
}

export type TicketSort = 'updated' | 'priority' | 'created' | 'key';

const SORT_EXPR: Record<TicketSort, SQL> = {
  updated: sql`${tickets.updatedAt}`,
  created: sql`${tickets.createdAt}`,
  priority: sql`(CASE ${tickets.priority} WHEN 'urgent' THEN 3 WHEN 'high' THEN 2 WHEN 'medium' THEN 1 ELSE 0 END)`,
  key: sql`(substr(${tickets.key}, 1, instr(${tickets.key}, '-') - 1) || ':' || printf('%09d', ${tickets.number}))`,
};

/** 정렬 키 값(커서에 담는 값). `SORT_EXPR`과 같은 계산이다. */
export function sortValueOf(row: TicketRow, sort: TicketSort): string | number {
  switch (sort) {
    case 'updated':
      return row.updatedAt;
    case 'created':
      return row.createdAt;
    case 'priority':
      return { urgent: 3, high: 2, medium: 1, low: 0 }[row.priority];
    case 'key':
      return `${row.key.slice(0, row.key.indexOf('-'))}:${String(row.number).padStart(9, '0')}`;
  }
}

function escapeLike(s: string): string {
  return s.replace(/[\\%_]/g, (c) => `\\${c}`);
}

function buildWhere(f: TicketFilter): SQL | undefined {
  const w: (SQL | undefined)[] = [];
  const inList = (col: Parameters<typeof inArray>[0], v: string[] | undefined): void => {
    if (v && v.length > 0) w.push(inArray(col, v));
  };
  inList(tickets.projectId, f.projectId);
  inList(tickets.type, f.type);
  inList(tickets.status, f.status);
  inList(tickets.priority, f.priority);
  inList(tickets.waitingFor, f.waitingFor);
  inList(tickets.holdReason, f.holdReason);
  inList(tickets.origin, f.origin);
  inList(tickets.grade, f.grade);
  inList(tickets.applyState, f.applyState);
  if (f.persona && f.persona.length > 0) {
    w.push(
      or(
        inArray(tickets.persona, f.persona as NonNullable<TicketRow['persona']>[]),
        sql`EXISTS (SELECT 1 FROM ${jobs} WHERE ${jobs.ticketId} = ${tickets.id} AND ${jobs.state} = 'running' AND ${inArray(jobs.persona, f.persona as NonNullable<TicketRow['persona']>[])})`,
      ),
    );
  }
  for (const l of f.label ?? []) {
    w.push(
      sql`EXISTS (SELECT 1 FROM ${ticketLabels} WHERE ${ticketLabels.ticketId} = ${tickets.id} AND ${ticketLabels.label} = ${l})`,
    );
  }
  if (f.createdFrom !== undefined) w.push(sql`${tickets.createdAt} >= ${f.createdFrom}`);
  if (f.createdTo !== undefined) w.push(sql`${tickets.createdAt} <= ${f.createdTo}`);
  if (f.updatedFrom !== undefined) w.push(sql`${tickets.updatedAt} >= ${f.updatedFrom}`);
  if (f.updatedTo !== undefined) w.push(sql`${tickets.updatedAt} <= ${f.updatedTo}`);
  if (f.quick === 'mine') {
    w.push(
      or(
        inArray(tickets.waitingFor, ['answer', 'approval', 'action']),
        eq(tickets.applyState, 'approval_waiting'),
      ),
    );
  } else if (f.quick === 'running') {
    w.push(
      sql`EXISTS (SELECT 1 FROM ${jobs} WHERE ${jobs.ticketId} = ${tickets.id} AND ${jobs.state} = 'running')`,
    );
  } else if (f.quick === 'open') {
    w.push(sql`${tickets.status} NOT IN ('done','canceled')`);
  }
  if (f.q !== undefined && f.q.trim() !== '') {
    const q = f.q.trim();
    const exact = sql`upper(${tickets.key}) = ${q.toUpperCase()}`;
    if (q.length >= 2) {
      const like = `%${escapeLike(q)}%`;
      w.push(
        or(
          exact,
          sql`${tickets.title} LIKE ${like} ESCAPE '\\'`,
          sql`${tickets.key} LIKE ${like} ESCAPE '\\'`,
        ),
      );
    } else {
      w.push(exact);
    }
  }
  if (!f.includeSubtasks && f.parentId === undefined) w.push(ne(tickets.type, 'subtask'));
  if (!f.includeSetup) w.push(ne(tickets.type, 'setup'));
  if (f.parentId !== undefined) w.push(eq(tickets.parentId, f.parentId));
  if (f.terminalSince !== undefined) {
    w.push(
      or(
        sql`${tickets.status} NOT IN ('done','canceled')`,
        sql`COALESCE(${tickets.completedAt}, ${tickets.updatedAt}) >= ${f.terminalSince}`,
      ),
    );
  }
  const defined = w.filter((x): x is SQL => x !== undefined);
  return defined.length > 0 ? and(...defined) : undefined;
}

export interface TicketQueryOptions {
  filter: TicketFilter;
  sort: TicketSort;
  order: 'asc' | 'desc';
  limit: number;
  cursor?: { sort: string | number; id: string };
}

/** `limit + 1`건을 읽어 다음 쪽 여부를 알 수 있게 한다. */
export function queryTickets(deps: RepoDeps, o: TicketQueryOptions): TicketRow[] {
  const expr = SORT_EXPR[o.sort];
  const base = buildWhere(o.filter);
  const asc_ = o.order === 'asc';
  const cursorWhere = o.cursor
    ? asc_
      ? sql`(${expr}, ${tickets.id}) > (${o.cursor.sort}, ${o.cursor.id})`
      : sql`(${expr}, ${tickets.id}) < (${o.cursor.sort}, ${o.cursor.id})`
    : undefined;
  const where = base && cursorWhere ? and(base, cursorWhere) : (base ?? cursorWhere);
  const q = deps.db.select().from(tickets);
  return (where ? q.where(where) : q)
    .orderBy(asc_ ? asc(expr) : desc(expr), asc_ ? asc(tickets.id) : desc(tickets.id))
    .limit(o.limit + 1)
    .all();
}

export function countTicketsFiltered(deps: RepoDeps, filter: TicketFilter): number {
  const where = buildWhere(filter);
  const q = deps.db.select({ n: sql<number>`count(*)` }).from(tickets);
  return (where ? q.where(where) : q).get()?.n ?? 0;
}

export function listByStatuses(
  deps: RepoDeps,
  statuses: readonly TicketStatus[],
  filter: TicketFilter,
  limit: number,
): TicketRow[] {
  const where = and(buildWhere(filter), inArray(tickets.status, [...statuses]));
  return deps.db
    .select()
    .from(tickets)
    .where(where)
    .orderBy(desc(tickets.updatedAt), desc(tickets.id))
    .limit(limit)
    .all();
}

/** 이 티켓을 `parentId`로 갖는 미완료(비종료) 하위 티켓 */
export function listOpenSubtasks(deps: RepoDeps, parentId: string): TicketRow[] {
  return deps.db
    .select()
    .from(tickets)
    .where(and(eq(tickets.parentId, parentId), sql`${tickets.status} NOT IN ('done','canceled')`))
    .orderBy(asc(tickets.planOrder))
    .all();
}

export function maxPlanOrder(deps: RepoDeps, parentId: string): number {
  return (
    deps.db
      .select({ m: sql<number | null>`max(${tickets.planOrder})` })
      .from(tickets)
      .where(eq(tickets.parentId, parentId))
      .get()?.m ?? 0
  );
}

export function countSubtasks(deps: RepoDeps, parentId: string): number {
  return (
    deps.db
      .select({ n: sql<number>`count(*)` })
      .from(tickets)
      .where(eq(tickets.parentId, parentId))
      .get()?.n ?? 0
  );
}

// ---- 계획 이력 ----

export function listPlansWithItems(deps: RepoDeps, ticketId: string, kind: 'impl' | 'spec') {
  const ps = deps.db
    .select()
    .from(plans)
    .where(and(eq(plans.ticketId, ticketId), eq(plans.kind, kind)))
    .orderBy(asc(plans.revision))
    .all();
  return ps.map((p) => ({
    revision: p.revision,
    kind: p.kind,
    supersededAt: p.supersededAt,
    items: deps.db
      .select()
      .from(planItems)
      .where(eq(planItems.planId, p.id))
      .orderBy(asc(planItems.seq))
      .all()
      .map((i) => ({
        seq: i.seq,
        title: i.title,
        detail: JSON.parse(i.detailJson) as unknown,
        subtaskId: i.subtaskId,
        docPath: i.docPath,
        docAction: i.docAction,
        state: i.state,
        commitSha: i.commitSha,
      })),
  }));
}
