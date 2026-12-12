import { and, asc, desc, eq, inArray, isNull, lte, or } from 'drizzle-orm';
import { aiSessions, commandRuns, jobs, limitEvents, runs } from '../schema/index.js';
import type { RepoDeps } from './deps.js';

// 07 3.6절: 큐(jobs)·AI 세션·run·명령 실행·한도 사건. 배정 정책(자원·동시 실행)은 queue 계층이 맡고,
// 여기서는 상태 전이를 조건부 UPDATE로 원자적으로 쓴다(부분 고유 인덱스가 중복 실행을 막는다).

export type JobRow = typeof jobs.$inferSelect;
export type RunRow = typeof runs.$inferSelect;
export type AiSessionRow = typeof aiSessions.$inferSelect;
export type CommandRunRow = typeof commandRuns.$inferSelect;

export interface EnqueueJobInput {
  projectId: string;
  ticketId: string;
  kind: JobRow['kind'];
  resource: JobRow['resource'];
  /** `resource='ai'`일 때만(18 4.1절). */
  persona?: JobRow['persona'];
  planItemId?: string | null;
  /** 0 = 중단 복구(맨 앞), 1 = 일반. */
  queueRank?: 0 | 1;
  notBeforeAt?: number | null;
  payload?: unknown;
}

export function enqueueJob(deps: RepoDeps, input: EnqueueJobInput): JobRow {
  const now = deps.clock.now();
  return deps.db
    .insert(jobs)
    .values({
      id: deps.ids.next(),
      projectId: input.projectId,
      ticketId: input.ticketId,
      kind: input.kind,
      resource: input.resource,
      persona: input.persona ?? null,
      planItemId: input.planItemId ?? null,
      queueRank: input.queueRank ?? 1,
      notBeforeAt: input.notBeforeAt ?? null,
      payloadJson: input.payload === undefined ? null : JSON.stringify(input.payload),
      queuedAt: now,
      createdAt: now,
    })
    .returning()
    .get();
}

export function getJob(deps: RepoDeps, id: string): JobRow | undefined {
  return deps.db.select().from(jobs).where(eq(jobs.id, id)).get();
}

export function getActiveJobForTicket(deps: RepoDeps, ticketId: string): JobRow | undefined {
  return deps.db
    .select()
    .from(jobs)
    .where(
      and(
        eq(jobs.ticketId, ticketId),
        or(eq(jobs.state, 'queued'), eq(jobs.state, 'running'), eq(jobs.state, 'waiting')),
      ),
    )
    .get();
}

export function listJobsByTicket(deps: RepoDeps, ticketId: string): JobRow[] {
  return deps.db
    .select()
    .from(jobs)
    .where(eq(jobs.ticketId, ticketId))
    .orderBy(asc(jobs.createdAt), asc(jobs.id))
    .all();
}

/** 배정 후보: `queued` 중 `not_before_at`이 지난 것을 중단 복구 → 등록 순으로. */
export function listDispatchableJobs(deps: RepoDeps, limit = 100): JobRow[] {
  const now = deps.clock.now();
  return deps.db
    .select()
    .from(jobs)
    .where(and(eq(jobs.state, 'queued'), or(isNull(jobs.notBeforeAt), lte(jobs.notBeforeAt, now))))
    .orderBy(asc(jobs.queueRank), asc(jobs.queuedAt), asc(jobs.id))
    .limit(limit)
    .all();
}

/** `queued` → `running`. 이미 다른 상태면 false. 고유 인덱스 위반(티켓당 1개 등)은 예외로 올라간다. */
export function markJobRunning(
  deps: RepoDeps,
  id: string,
  opts: { portSlot?: number | null } = {},
): boolean {
  return (
    deps.db
      .update(jobs)
      .set({
        state: 'running',
        waitReason: null,
        portSlot: opts.portSlot ?? null,
        resourceWaitSinceAt: null,
      })
      .where(and(eq(jobs.id, id), eq(jobs.state, 'queued')))
      .run().changes === 1
  );
}

/** `running` → `waiting`(답변·승인·조치·한도). 자원 대기는 일시정지 트랜잭션(19 7.2절)이 따로 쓴다. */
export function markJobWaiting(
  deps: RepoDeps,
  id: string,
  reason: Exclude<JobRow['waitReason'], null>,
  opts: { notBeforeAt?: number | null } = {},
): boolean {
  return (
    deps.db
      .update(jobs)
      .set({
        state: 'waiting',
        waitReason: reason,
        portSlot: null,
        notBeforeAt: opts.notBeforeAt ?? null,
      })
      .where(and(eq(jobs.id, id), or(eq(jobs.state, 'running'), eq(jobs.state, 'queued'))))
      .run().changes === 1
  );
}

/** `waiting` → `queued`(재개). 같은 작업을 이어 가는 대기이므로 재시도 횟수는 건드리지 않는다. */
export function resumeJob(deps: RepoDeps, id: string, opts: { queueRank?: 0 | 1 } = {}): boolean {
  return (
    deps.db
      .update(jobs)
      .set({
        state: 'queued',
        waitReason: null,
        queueRank: opts.queueRank ?? 1,
        queuedAt: deps.clock.now(),
      })
      .where(and(eq(jobs.id, id), eq(jobs.state, 'waiting')))
      .run().changes === 1
  );
}

export function finishJob(
  deps: RepoDeps,
  id: string,
  state: 'succeeded' | 'failed' | 'canceled',
): boolean {
  return (
    deps.db
      .update(jobs)
      .set({ state, waitReason: null, portSlot: null, finishedAt: deps.clock.now() })
      .where(
        and(
          eq(jobs.id, id),
          or(eq(jobs.state, 'queued'), eq(jobs.state, 'running'), eq(jobs.state, 'waiting')),
        ),
      )
      .run().changes === 1
  );
}

// ---- AI 세션 ----

export function createAiSession(
  deps: RepoDeps,
  input: Pick<AiSessionRow, 'id' | 'projectId' | 'ticketId' | 'cwd' | 'persona'>,
): AiSessionRow {
  const now = deps.clock.now();
  return deps.db
    .insert(aiSessions)
    .values({ ...input, createdAt: now, lastUsedAt: now })
    .returning()
    .get();
}

export function getAiSession(deps: RepoDeps, id: string): AiSessionRow | undefined {
  return deps.db.select().from(aiSessions).where(eq(aiSessions.id, id)).get();
}

export function latestResumableSession(
  deps: RepoDeps,
  ticketId: string,
  persona: AiSessionRow['persona'],
): AiSessionRow | undefined {
  return deps.db
    .select()
    .from(aiSessions)
    .where(
      and(
        eq(aiSessions.ticketId, ticketId),
        eq(aiSessions.persona, persona),
        eq(aiSessions.resumable, 1),
      ),
    )
    .orderBy(desc(aiSessions.lastUsedAt))
    .limit(1)
    .get();
}

export function touchAiSession(
  deps: RepoDeps,
  id: string,
  opts: { resumable?: boolean } = {},
): void {
  deps.db
    .update(aiSessions)
    .set({
      lastUsedAt: deps.clock.now(),
      ...(opts.resumable === undefined ? {} : { resumable: opts.resumable ? 1 : 0 }),
    })
    .where(eq(aiSessions.id, id))
    .run();
}

// ---- run ----

export interface StartRunInput {
  jobId: string;
  projectId: string;
  ticketId: string;
  sessionId: string;
  persona: RunRow['persona'];
  config: unknown;
  input: unknown;
  logDir: string;
  model?: string | null;
  headBefore?: string | null;
}

export function startRun(deps: RepoDeps, input: StartRunInput): RunRow {
  return deps.db.transaction((tx) => {
    const last = tx
      .select({ n: runs.attemptNo })
      .from(runs)
      .where(eq(runs.jobId, input.jobId))
      .orderBy(desc(runs.attemptNo))
      .limit(1)
      .get();
    return tx
      .insert(runs)
      .values({
        id: deps.ids.next(),
        jobId: input.jobId,
        projectId: input.projectId,
        ticketId: input.ticketId,
        sessionId: input.sessionId,
        attemptNo: (last?.n ?? 0) + 1,
        persona: input.persona,
        model: input.model ?? null,
        configJson: JSON.stringify(input.config),
        inputJson: JSON.stringify(input.input),
        logDir: input.logDir,
        headBefore: input.headBefore ?? null,
        startedAt: deps.clock.now(),
      })
      .returning()
      .get();
  });
}

export function recordRunProcess(
  deps: RepoDeps,
  id: string,
  p: { pid: number; pgid: number; procStartTicks?: number | null },
): void {
  deps.db
    .update(runs)
    .set({ pid: p.pid, pgid: p.pgid, procStartTicks: p.procStartTicks ?? null })
    .where(eq(runs.id, id))
    .run();
}

export interface FinishRunInput {
  status: Exclude<RunRow['status'], 'running'>;
  interruptReason?: RunRow['interruptReason'];
  exitCode?: number | null;
  verifyExitCode?: number | null;
  turns?: number | null;
  costUsd?: number | null;
  headAfter?: string | null;
  failureSummary?: string | null;
  result?: unknown;
  limitEventId?: string | null;
}

/** `running` run만 끝낸다. 이미 끝났으면 false. */
export function finishRun(deps: RepoDeps, id: string, f: FinishRunInput): boolean {
  return (
    deps.db
      .update(runs)
      .set({
        status: f.status,
        interruptReason: f.status === 'interrupted' ? (f.interruptReason ?? null) : null,
        exitCode: f.exitCode ?? null,
        verifyExitCode: f.verifyExitCode ?? null,
        turns: f.turns ?? null,
        costUsd: f.costUsd ?? null,
        headAfter: f.headAfter ?? null,
        failureSummary: f.failureSummary ?? null,
        resultJson: f.result === undefined ? null : JSON.stringify(f.result),
        limitEventId: f.limitEventId ?? null,
        endedAt: deps.clock.now(),
      })
      .where(and(eq(runs.id, id), eq(runs.status, 'running')))
      .run().changes === 1
  );
}

export function getRun(deps: RepoDeps, id: string): RunRow | undefined {
  return deps.db.select().from(runs).where(eq(runs.id, id)).get();
}

export function listRunsByTicket(deps: RepoDeps, ticketId: string): RunRow[] {
  return deps.db
    .select()
    .from(runs)
    .where(eq(runs.ticketId, ticketId))
    .orderBy(asc(runs.startedAt), asc(runs.id))
    .all();
}

/** 기동 복구용: 끝나지 않은 run. */
export function listRunningRuns(deps: RepoDeps): RunRow[] {
  return deps.db.select().from(runs).where(eq(runs.status, 'running')).all();
}

// ---- 명령 실행 ----

export interface StartCommandRunInput {
  jobId: string;
  runId?: string | null;
  kind: CommandRunRow['kind'];
  /** 비밀값을 가린 뒤의 명령 문자열. */
  command: string;
  logPath: string;
}

export function startCommandRun(deps: RepoDeps, input: StartCommandRunInput): CommandRunRow {
  return deps.db
    .insert(commandRuns)
    .values({
      id: deps.ids.next(),
      jobId: input.jobId,
      runId: input.runId ?? null,
      kind: input.kind,
      command: input.command,
      status: 'running',
      logPath: input.logPath,
      startedAt: deps.clock.now(),
    })
    .returning()
    .get();
}

export function finishCommandRun(
  deps: RepoDeps,
  id: string,
  f: {
    status: Exclude<CommandRunRow['status'], 'running'>;
    interruptReason?: CommandRunRow['interruptReason'];
    exitCode?: number | null;
  },
): boolean {
  return (
    deps.db
      .update(commandRuns)
      .set({
        status: f.status,
        interruptReason: f.status === 'interrupted' ? (f.interruptReason ?? null) : null,
        exitCode: f.exitCode ?? null,
        endedAt: deps.clock.now(),
      })
      .where(and(eq(commandRuns.id, id), eq(commandRuns.status, 'running')))
      .run().changes === 1
  );
}

export function listCommandRuns(deps: RepoDeps, jobId: string): CommandRunRow[] {
  return deps.db
    .select()
    .from(commandRuns)
    .where(eq(commandRuns.jobId, jobId))
    .orderBy(asc(commandRuns.startedAt), asc(commandRuns.id))
    .all();
}

// ---- 사용량 한도 사건(전 프로젝트 공통, 열린 것은 최대 1건) ----

export function getOpenLimitEvent(deps: RepoDeps) {
  return deps.db.select().from(limitEvents).where(isNull(limitEvents.clearedAt)).get();
}

/** 열린 사건이 있으면 그것을 돌려 주고(`created=false`), 없으면 새로 연다. */
export function openLimitEvent(
  deps: RepoDeps,
  input: { resumeAt: number; sourceText?: string | null },
) {
  return deps.db.transaction((tx) => {
    const open = tx.select().from(limitEvents).where(isNull(limitEvents.clearedAt)).get();
    if (open) return { event: open, created: false };
    const event = tx
      .insert(limitEvents)
      .values({
        id: deps.ids.next(),
        detectedAt: deps.clock.now(),
        resumeAt: input.resumeAt,
        sourceText: input.sourceText ?? null,
      })
      .returning()
      .get();
    return { event, created: true };
  });
}

export function clearLimitEvent(deps: RepoDeps, id: string): boolean {
  return (
    deps.db
      .update(limitEvents)
      .set({ clearedAt: deps.clock.now() })
      .where(and(eq(limitEvents.id, id), isNull(limitEvents.clearedAt)))
      .run().changes === 1
  );
}

// ---- 12 5절 티켓 API 보조 ----

/** 실행 중(`running`)인 작업을 티켓별로 */
export function getJobsRunningFor(deps: RepoDeps, ticketIds: string[]): Map<string, JobRow> {
  const out = new Map<string, JobRow>();
  if (ticketIds.length === 0) return out;
  const rows = deps.db
    .select()
    .from(jobs)
    .where(and(inArray(jobs.ticketId, ticketIds), eq(jobs.state, 'running')))
    .all();
  for (const r of rows) out.set(r.ticketId, r);
  return out;
}

/** "재시도"·"계속"처럼 횟수를 0으로 되돌리는 동작(05 3절 `reset_*`). */
export function resetJobCounters(
  deps: RepoDeps,
  ticketId: string,
  opts: { retry?: boolean; limitWait?: boolean },
): void {
  const set: { retryCount?: number; limitWaitCount?: number } = {};
  if (opts.retry) set.retryCount = 0;
  if (opts.limitWait) set.limitWaitCount = 0;
  if (Object.keys(set).length === 0) return;
  deps.db
    .update(jobs)
    .set(set)
    .where(
      and(
        eq(jobs.ticketId, ticketId),
        or(eq(jobs.state, 'queued'), eq(jobs.state, 'running'), eq(jobs.state, 'waiting')),
      ),
    )
    .run();
}

/** 대기 중(`waiting`) 작업의 대기 사유만 바꾼다(예: 질문 보류 `answer` → `action`). */
export function setJobWaitReason(
  deps: RepoDeps,
  id: string,
  reason: Exclude<JobRow['waitReason'], null>,
): boolean {
  return (
    deps.db
      .update(jobs)
      .set({ waitReason: reason })
      .where(and(eq(jobs.id, id), eq(jobs.state, 'waiting')))
      .run().changes === 1
  );
}
