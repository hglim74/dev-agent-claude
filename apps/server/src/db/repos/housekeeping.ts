import { and, asc, desc, eq, gte, isNull, sql } from 'drizzle-orm';
import {
  cleanupItems,
  cleanupLocks,
  cleanupRuns,
  incidents,
  selfUpdates,
} from '../schema/index.js';
import type { RepoDeps } from './deps.js';

// 07 3.10절(디스크 정리)·3.11절(자가 장애·운영 반영).

export type CleanupRunRow = typeof cleanupRuns.$inferSelect;
export type CleanupItemRow = typeof cleanupItems.$inferSelect;
export type IncidentRow = typeof incidents.$inferSelect;
export type SelfUpdateRow = typeof selfUpdates.$inferSelect;

// ---- 정리 회차 ----

/** 회차를 시작한다. 이미 진행 중인 회차가 있으면(고유 인덱스) 예외. */
export function startCleanupRun(
  deps: RepoDeps,
  input: {
    triggerKind: CleanupRunRow['triggerKind'];
    autoDelete: boolean;
    startFreeGb: number;
    targetGb: number;
  },
): CleanupRunRow {
  return deps.db
    .insert(cleanupRuns)
    .values({
      id: deps.ids.next(),
      triggerKind: input.triggerKind,
      autoDelete: input.autoDelete ? 1 : 0,
      startFreeGb: input.startFreeGb,
      targetGb: input.targetGb,
      startedAt: deps.clock.now(),
    })
    .returning()
    .get();
}

export function finishCleanupRun(
  deps: RepoDeps,
  id: string,
  f: {
    result: NonNullable<CleanupRunRow['result']>;
    endFreeGb?: number | null;
    freedBytes?: number;
  },
): boolean {
  return (
    deps.db
      .update(cleanupRuns)
      .set({
        result: f.result,
        endFreeGb: f.endFreeGb ?? null,
        ...(f.freedBytes === undefined ? {} : { freedBytes: f.freedBytes }),
        endedAt: deps.clock.now(),
      })
      .where(and(eq(cleanupRuns.id, id), isNull(cleanupRuns.endedAt)))
      .run().changes === 1
  );
}

export function markCleanupScanned(deps: RepoDeps, id: string, partial: boolean): void {
  deps.db
    .update(cleanupRuns)
    .set({ scannedAt: deps.clock.now(), scanPartial: partial ? 1 : 0 })
    .where(eq(cleanupRuns.id, id))
    .run();
}

export function getRunningCleanupRun(deps: RepoDeps): CleanupRunRow | undefined {
  return deps.db.select().from(cleanupRuns).where(isNull(cleanupRuns.endedAt)).get();
}

export function listCleanupRuns(deps: RepoDeps, limit = 50): CleanupRunRow[] {
  return deps.db
    .select()
    .from(cleanupRuns)
    .orderBy(desc(cleanupRuns.startedAt), desc(cleanupRuns.id))
    .limit(limit)
    .all();
}

export function addCleanupItem(
  deps: RepoDeps,
  input: Pick<CleanupItemRow, 'runId' | 'rule' | 'path' | 'state'> &
    Partial<
      Pick<
        CleanupItemRow,
        'projectId' | 'sizeBytes' | 'modifiedAt' | 'inode' | 'reason' | 'renamedPath'
      >
    >,
): CleanupItemRow {
  const now = deps.clock.now();
  return deps.db
    .insert(cleanupItems)
    .values({ ...input, id: deps.ids.next(), createdAt: now, updatedAt: now })
    .returning()
    .get();
}

export function updateCleanupItem(
  deps: RepoDeps,
  id: string,
  patch: Partial<Pick<CleanupItemRow, 'state' | 'reason' | 'renamedPath' | 'sizeBytes'>>,
): boolean {
  return (
    deps.db
      .update(cleanupItems)
      .set({ ...patch, updatedAt: deps.clock.now() })
      .where(eq(cleanupItems.id, id))
      .run().changes === 1
  );
}

/** 후보 승인: `candidate` → `deleting`. 갱신 조건에 `state='candidate'`를 넣어 1회만 처리한다. */
export function approveCleanupCandidate(deps: RepoDeps, id: string, userId: string): boolean {
  const now = deps.clock.now();
  return (
    deps.db
      .update(cleanupItems)
      .set({ state: 'deleting', approvedBy: userId, approvedAt: now, updatedAt: now })
      .where(and(eq(cleanupItems.id, id), eq(cleanupItems.state, 'candidate')))
      .run().changes === 1
  );
}

export function listCleanupItems(deps: RepoDeps, runId: string): CleanupItemRow[] {
  return deps.db
    .select()
    .from(cleanupItems)
    .where(eq(cleanupItems.runId, runId))
    .orderBy(asc(cleanupItems.state), desc(cleanupItems.sizeBytes), asc(cleanupItems.id))
    .all();
}

/** 후보 화면: `scanned_at`이 가장 최근인 회차의 `candidate` 행. */
export function listLatestCandidates(deps: RepoDeps): CleanupItemRow[] {
  const run = deps.db
    .select()
    .from(cleanupRuns)
    .where(sql`${cleanupRuns.scannedAt} IS NOT NULL`)
    .orderBy(desc(cleanupRuns.scannedAt))
    .limit(1)
    .get();
  if (!run) return [];
  return deps.db
    .select()
    .from(cleanupItems)
    .where(and(eq(cleanupItems.runId, run.id), eq(cleanupItems.state, 'candidate')))
    .orderBy(desc(cleanupItems.sizeBytes), asc(cleanupItems.id))
    .all();
}

/** 중단 복구: `deleting`으로 남은 항목. */
export function listDeletingItems(deps: RepoDeps): CleanupItemRow[] {
  return deps.db.select().from(cleanupItems).where(eq(cleanupItems.state, 'deleting')).all();
}

// ---- 정리 잠금(항목 1개를 지우는 동안만) ----

/** 이미 같은 경로 잠금이 있으면 false. */
export function acquireCleanupLock(
  deps: RepoDeps,
  input: { path: string; projectId?: string | null; runId: string },
): boolean {
  return (
    deps.db
      .insert(cleanupLocks)
      .values({
        path: input.path,
        projectId: input.projectId ?? null,
        runId: input.runId,
        createdAt: deps.clock.now(),
      })
      .onConflictDoNothing()
      .run().changes === 1
  );
}

export function releaseCleanupLock(deps: RepoDeps, path: string): void {
  deps.db.delete(cleanupLocks).where(eq(cleanupLocks.path, path)).run();
}

export function isProjectCleanupLocked(deps: RepoDeps, projectId: string): boolean {
  return (
    deps.db
      .select({ p: cleanupLocks.path })
      .from(cleanupLocks)
      .where(eq(cleanupLocks.projectId, projectId))
      .get() !== undefined
  );
}

/** 기동 시 남은 잠금을 모두 지운다(20 7.3절). */
export function clearAllCleanupLocks(deps: RepoDeps): number {
  return deps.db.delete(cleanupLocks).run().changes;
}

// ---- 자가 장애 ----

export function recordIncident(
  deps: RepoDeps,
  input: Omit<typeof incidents.$inferInsert, 'id' | 'occurredAt' | 'detailJson'> & {
    detail: unknown;
    occurredAt?: number;
  },
): IncidentRow {
  const { detail, occurredAt, ...rest } = input;
  return deps.db
    .insert(incidents)
    .values({
      ...rest,
      id: deps.ids.next(),
      detailJson: JSON.stringify(detail),
      occurredAt: occurredAt ?? deps.clock.now(),
    })
    .returning()
    .get();
}

export function listIncidentsByFingerprint(deps: RepoDeps, fingerprint: string): IncidentRow[] {
  return deps.db
    .select()
    .from(incidents)
    .where(eq(incidents.fingerprint, fingerprint))
    .orderBy(desc(incidents.occurredAt), desc(incidents.id))
    .all();
}

/** 지문별 발생 횟수·최초·최근 시각(`incidents` 집계). 90일 보관으로 지워진 발생분은 빠진다. */
export function summarizeIncident(deps: RepoDeps, fingerprint: string) {
  const r = deps.db
    .select({
      count: sql<number>`count(*)`,
      first: sql<number | null>`min(${incidents.occurredAt})`,
      last: sql<number | null>`max(${incidents.occurredAt})`,
    })
    .from(incidents)
    .where(eq(incidents.fingerprint, fingerprint))
    .get()!;
  return { count: r.count, firstAt: r.first, lastAt: r.last };
}

// ---- 운영 반영 이력 ----

export function startSelfUpdate(
  deps: RepoDeps,
  input: Pick<typeof selfUpdates.$inferInsert, 'id' | 'fromCommitSha' | 'toCommitSha' | 'mode'> &
    Partial<
      Pick<
        typeof selfUpdates.$inferInsert,
        | 'ticketId'
        | 'tagName'
        | 'approvalId'
        | 'hasMigration'
        | 'dispatchWasPaused'
        | 'previousReleasePath'
        | 'backupPath'
      >
    >,
): SelfUpdateRow {
  return deps.db
    .insert(selfUpdates)
    .values({ ...input, requestedAt: deps.clock.now() })
    .returning()
    .get();
}

export function updateSelfUpdateStep(
  deps: RepoDeps,
  id: string,
  patch: Partial<
    Pick<
      SelfUpdateRow,
      | 'step'
      | 'waitRetryCount'
      | 'backupPath'
      | 'previousReleasePath'
      | 'switchedAt'
      | 'dispatchWasPaused'
      | 'hasMigration'
      | 'tagName'
    >
  >,
): boolean {
  return (
    deps.db
      .update(selfUpdates)
      .set(patch)
      .where(and(eq(selfUpdates.id, id), isNull(selfUpdates.endedAt)))
      .run().changes === 1
  );
}

export function finishSelfUpdate(
  deps: RepoDeps,
  id: string,
  f: { result: NonNullable<SelfUpdateRow['result']>; failureSummary?: string | null },
): boolean {
  return (
    deps.db
      .update(selfUpdates)
      .set({
        result: f.result,
        failureSummary: f.failureSummary ?? null,
        endedAt: deps.clock.now(),
      })
      .where(and(eq(selfUpdates.id, id), isNull(selfUpdates.endedAt)))
      .run().changes === 1
  );
}

export function getRunningSelfUpdate(deps: RepoDeps): SelfUpdateRow | undefined {
  return deps.db.select().from(selfUpdates).where(isNull(selfUpdates.endedAt)).get();
}

/** 반영·롤백 이력(최신순). `ticketId`가 있으면 그 티켓의 것만. */
export function listSelfUpdates(
  deps: RepoDeps,
  filter: { ticketId?: string } = {},
  max = 5000,
): SelfUpdateRow[] {
  return deps.db
    .select()
    .from(selfUpdates)
    .where(filter.ticketId ? eq(selfUpdates.ticketId, filter.ticketId) : undefined)
    .orderBy(desc(selfUpdates.requestedAt), desc(selfUpdates.id))
    .limit(max)
    .all();
}

/** 자동 반영·롤백 횟수 상한(21 6.2절) 계산용: `since` 이후의 반영 시도를 모드·결과별로 센다. */
export function countSelfUpdates(
  deps: RepoDeps,
  since: number,
  filter: { mode?: SelfUpdateRow['mode']; result?: NonNullable<SelfUpdateRow['result']> } = {},
): number {
  const conds = [gte(selfUpdates.requestedAt, since)];
  if (filter.mode) conds.push(eq(selfUpdates.mode, filter.mode));
  if (filter.result) conds.push(eq(selfUpdates.result, filter.result));
  return deps.db
    .select({ c: sql<number>`count(*)` })
    .from(selfUpdates)
    .where(and(...conds))
    .get()!.c;
}

export function getCleanupRun(deps: RepoDeps, id: string): CleanupRunRow | undefined {
  return deps.db.select().from(cleanupRuns).where(eq(cleanupRuns.id, id)).get();
}

export function getCleanupItem(deps: RepoDeps, id: string): CleanupItemRow | undefined {
  return deps.db.select().from(cleanupItems).where(eq(cleanupItems.id, id)).get();
}

/** 가장 최근 스캔(`scanned_at`) 회차. 없으면 undefined */
export function getLatestScanRun(deps: RepoDeps): CleanupRunRow | undefined {
  return deps.db
    .select()
    .from(cleanupRuns)
    .where(sql`${cleanupRuns.scannedAt} IS NOT NULL`)
    .orderBy(desc(cleanupRuns.scannedAt))
    .limit(1)
    .get();
}

export function listCleanupRunItems(
  deps: RepoDeps,
  runId: string,
  state?: CleanupItemRow['state'],
): CleanupItemRow[] {
  return deps.db
    .select()
    .from(cleanupItems)
    .where(
      state
        ? and(eq(cleanupItems.runId, runId), eq(cleanupItems.state, state))
        : eq(cleanupItems.runId, runId),
    )
    .orderBy(desc(cleanupItems.sizeBytes), asc(cleanupItems.id))
    .all();
}

export function markCleanupRunInterrupted(deps: RepoDeps, id: string): void {
  deps.db
    .update(cleanupRuns)
    .set({ result: 'interrupted', endedAt: deps.clock.now() })
    .where(and(eq(cleanupRuns.id, id), isNull(cleanupRuns.endedAt)))
    .run();
}

export function addCleanupRunFreed(deps: RepoDeps, id: string, bytes: number): void {
  deps.db
    .update(cleanupRuns)
    .set({ freedBytes: sql`${cleanupRuns.freedBytes} + ${bytes}` })
    .where(eq(cleanupRuns.id, id))
    .run();
}
