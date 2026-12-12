import { and, desc, eq, gte, inArray, lt, lte, or, sql, type SQL } from 'drizzle-orm';
import { auditLogs, commandRuns, jobs, runs, tickets } from '../schema/index.js';
import type { RepoDeps } from './deps.js';

// 12 11.1절: run·작업·명령·감사 로그 목록(최신순, 커서).

export interface Before {
  at: number;
  id: string;
}

export interface RunListFilter {
  projectId?: string;
  /** 상위 티켓 ID. 하위 티켓의 run도 포함 */
  ticketId?: string;
  status?: (typeof runs.$inferSelect)['status'];
  from?: number;
  to?: number;
  before?: Before;
  limit: number;
}

export function listRunsPage(deps: RepoDeps, f: RunListFilter) {
  const c: (SQL | undefined)[] = [];
  if (f.projectId) c.push(eq(runs.projectId, f.projectId));
  if (f.ticketId) {
    const subs = deps.db
      .select({ id: tickets.id })
      .from(tickets)
      .where(eq(tickets.parentId, f.ticketId));
    c.push(or(eq(runs.ticketId, f.ticketId), inArray(runs.ticketId, subs)));
  }
  if (f.status) c.push(eq(runs.status, f.status));
  if (f.from !== undefined) c.push(gte(runs.startedAt, f.from));
  if (f.to !== undefined) c.push(lte(runs.startedAt, f.to));
  if (f.before) {
    c.push(
      or(
        lt(runs.startedAt, f.before.at),
        and(eq(runs.startedAt, f.before.at), lt(runs.id, f.before.id)),
      ),
    );
  }
  return deps.db
    .select()
    .from(runs)
    .where(and(...c))
    .orderBy(desc(runs.startedAt), desc(runs.id))
    .limit(f.limit)
    .all();
}

export function listJobsPage(
  deps: RepoDeps,
  ticketId: string,
  before: Before | undefined,
  limit: number,
) {
  const c: (SQL | undefined)[] = [eq(jobs.ticketId, ticketId)];
  if (before) {
    c.push(
      or(lt(jobs.createdAt, before.at), and(eq(jobs.createdAt, before.at), lt(jobs.id, before.id))),
    );
  }
  return deps.db
    .select()
    .from(jobs)
    .where(and(...c))
    .orderBy(desc(jobs.createdAt), desc(jobs.id))
    .limit(limit)
    .all();
}

export interface CommandListFilter {
  jobId?: string;
  ticketId?: string;
  kind?: (typeof commandRuns.$inferSelect)['kind'];
  before?: Before;
  limit: number;
}

export function listCommandRunsPage(deps: RepoDeps, f: CommandListFilter) {
  const c: (SQL | undefined)[] = [];
  if (f.jobId) c.push(eq(commandRuns.jobId, f.jobId));
  if (f.ticketId) {
    c.push(
      inArray(
        commandRuns.jobId,
        deps.db.select({ id: jobs.id }).from(jobs).where(eq(jobs.ticketId, f.ticketId)),
      ),
    );
  }
  if (f.kind) c.push(eq(commandRuns.kind, f.kind));
  if (f.before) {
    c.push(
      or(
        lt(commandRuns.startedAt, f.before.at),
        and(eq(commandRuns.startedAt, f.before.at), lt(commandRuns.id, f.before.id)),
      ),
    );
  }
  return deps.db
    .select()
    .from(commandRuns)
    .where(and(...c))
    .orderBy(desc(commandRuns.startedAt), desc(commandRuns.id))
    .limit(f.limit)
    .all();
}

export function getCommandRun(deps: RepoDeps, id: string) {
  return deps.db.select().from(commandRuns).where(eq(commandRuns.id, id)).get();
}

export interface AuditListFilter {
  from?: number;
  to?: number;
  action?: string;
  targetType?: string;
  targetId?: string;
  projectId?: string;
  result?: (typeof auditLogs.$inferSelect)['result'];
  before?: Before;
  limit: number;
}

export function listAuditPage(deps: RepoDeps, f: AuditListFilter) {
  const c: (SQL | undefined)[] = [];
  if (f.from !== undefined) c.push(gte(auditLogs.createdAt, f.from));
  if (f.to !== undefined) c.push(lte(auditLogs.createdAt, f.to));
  if (f.action) c.push(eq(auditLogs.action, f.action));
  if (f.targetType) c.push(eq(auditLogs.targetType, f.targetType));
  if (f.targetId) c.push(eq(auditLogs.targetId, f.targetId));
  if (f.projectId) c.push(eq(auditLogs.projectId, f.projectId));
  if (f.result) c.push(eq(auditLogs.result, f.result));
  if (f.before) {
    c.push(
      or(
        lt(auditLogs.createdAt, f.before.at),
        and(eq(auditLogs.createdAt, f.before.at), lt(auditLogs.id, f.before.id)),
      ),
    );
  }
  return deps.db
    .select()
    .from(auditLogs)
    .where(and(...c))
    .orderBy(desc(auditLogs.createdAt), desc(auditLogs.id))
    .limit(f.limit)
    .all();
}

/** 티켓의 최근 run N건(최신순) */
export function listRecentRunsOfTicket(deps: RepoDeps, ticketId: string, n: number) {
  return deps.db
    .select()
    .from(runs)
    .where(eq(runs.ticketId, ticketId))
    .orderBy(desc(runs.startedAt), desc(runs.id))
    .limit(n)
    .all();
}

export const sqlCount = sql<number>`count(*)`;
