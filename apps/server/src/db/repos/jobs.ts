import { and, asc, desc, eq, inArray, isNull, lte, or, sql } from 'drizzle-orm';
import { aiSessions, commandRuns, jobs, limitEvents, runs, tickets } from '../schema/index.js';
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

/** 그 작업 폴더(cwd)에서 가장 최근에 시작한 AI 세션(없으면 undefined) */
export function latestSessionByCwd(deps: RepoDeps, cwd: string): AiSessionRow | undefined {
  return deps.db
    .select()
    .from(aiSessions)
    .where(eq(aiSessions.cwd, cwd))
    .orderBy(desc(aiSessions.createdAt), desc(aiSessions.id))
    .limit(1)
    .get();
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
    // 21 6.2절: 자가 장애 티켓의 AI run 총수(재시도·이어하기 포함)를 센다.
    tx.update(tickets)
      .set({ incidentRunCount: sql`${tickets.incidentRunCount} + 1` })
      .where(
        and(
          eq(tickets.id, input.ticketId),
          eq(tickets.origin, 'system'),
          eq(tickets.type, 'issue'),
        ),
      )
      .run();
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

/** 열린 사건의 해제 시각을 더 늦은 쪽으로 바꾼다(08 8.3절 1). 바뀐 사건을 돌려 준다. */
export function extendLimitEvent(deps: RepoDeps, id: string, resumeAt: number) {
  return deps.db
    .update(limitEvents)
    .set({ resumeAt: sql`max(${limitEvents.resumeAt}, ${resumeAt})` })
    .where(and(eq(limitEvents.id, id), isNull(limitEvents.clearedAt)))
    .returning()
    .get();
}

/** 작업의 `limit_wait_count`를 1 올리고 새 값을 돌려 준다. */
export function bumpLimitWaitCount(deps: RepoDeps, jobId: string): number {
  const row = deps.db
    .update(jobs)
    .set({ limitWaitCount: sql`${jobs.limitWaitCount} + 1` })
    .where(eq(jobs.id, jobId))
    .returning({ n: jobs.limitWaitCount })
    .get();
  return row?.n ?? 0;
}

/** `waiting` 작업의 대기 사유만 바꾼다(한도 대기 중 일시정지 등). */
export function retargetWaitingJob(
  deps: RepoDeps,
  id: string,
  reason: Exclude<JobRow['waitReason'], null>,
): boolean {
  return (
    deps.db
      .update(jobs)
      .set({ waitReason: reason, notBeforeAt: null })
      .where(and(eq(jobs.id, id), eq(jobs.state, 'waiting')))
      .run().changes === 1
  );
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
        // `OR` 조합은 부분 인덱스와 함께 SQLite 쿼리 플래너 오류("internal query planner error")를 낸다.
        inArray(jobs.state, ['queued', 'running', 'waiting']),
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

// ---- 스케줄러·복구 보조(08 3.3·3.4절) ----

/** 배정 후보: `queued`이고 `not_before_at`이 지난 작업(정렬은 queue 계층이 한다). */
export function listQueuedJobs(deps: RepoDeps): JobRow[] {
  const now = deps.clock.now();
  return deps.db
    .select()
    .from(jobs)
    .where(and(eq(jobs.state, 'queued'), or(isNull(jobs.notBeforeAt), lte(jobs.notBeforeAt, now))))
    .all();
}

export function listJobsByState(deps: RepoDeps, state: JobRow['state']): JobRow[] {
  return deps.db.select().from(jobs).where(eq(jobs.state, state)).all();
}

export function listRunningJobs(deps: RepoDeps): JobRow[] {
  return listJobsByState(deps, 'running');
}

/** 해당 작업이 `running`인 run(보통 0~1개). */
export function listRunningRunsOfJob(deps: RepoDeps, jobId: string): RunRow[] {
  return deps.db
    .select()
    .from(runs)
    .where(and(eq(runs.jobId, jobId), eq(runs.status, 'running')))
    .all();
}

export function listRunningCommandRuns(deps: RepoDeps): CommandRunRow[] {
  return deps.db.select().from(commandRuns).where(eq(commandRuns.status, 'running')).all();
}

/**
 * 서버 중단 복구: `running` → `queued`(`queue_rank=0`), `interrupt_count+1`. 3 이상이면 `waiting`(`action`)으로
 * 자동 재개를 멈춘다. 재시도 횟수는 쓰지 않는다. 이미 `running`이 아니면 `undefined`.
 */
export function interruptJobForServer(
  deps: RepoDeps,
  id: string,
  maxConsecutive = 3,
): { job: JobRow; consecutive: number; stopped: boolean } | undefined {
  return deps.db.transaction((tx) => {
    const cur = tx.select().from(jobs).where(eq(jobs.id, id)).get();
    if (cur?.state !== 'running') return undefined;
    const consecutive = cur.interruptCount + 1;
    const stopped = consecutive >= maxConsecutive;
    const job = tx
      .update(jobs)
      .set(
        stopped
          ? { state: 'waiting', waitReason: 'action', interruptCount: consecutive, portSlot: null }
          : {
              state: 'queued',
              waitReason: null,
              queueRank: 0,
              interruptCount: consecutive,
              portSlot: null,
            },
      )
      .where(eq(jobs.id, id))
      .returning()
      .get();
    return { job, consecutive, stopped };
  });
}

/** 같은 작업을 다시 `queued`로(자동 재시도). `queued_at`은 바꾸지 않아 원래 순서를 지킨다(INH-30). */
export function requeueJobForRetry(deps: RepoDeps, id: string): boolean {
  return (
    deps.db
      .update(jobs)
      .set({
        state: 'queued',
        waitReason: null,
        portSlot: null,
        retryCount: sql`${jobs.retryCount} + 1`,
        interruptCount: 0,
      })
      .where(and(eq(jobs.id, id), eq(jobs.state, 'running')))
      .run().changes === 1
  );
}

/** run이 `interrupted` 외의 결과로 끝나면 연속 중단 횟수를 0으로 돌린다(08 3.4절). */
export function resetInterruptCount(deps: RepoDeps, id: string): void {
  deps.db.update(jobs).set({ interruptCount: 0 }).where(eq(jobs.id, id)).run();
}

/** `running`의 포트 번호를 비운다. */
export function clearAllPortSlots(deps: RepoDeps): number {
  return deps.db
    .update(jobs)
    .set({ portSlot: null })
    .where(sql`${jobs.portSlot} IS NOT NULL`)
    .run().changes;
}

// ---- 자원 일시정지·재개(19 7·8절) ----

export interface ResourcePauseInput {
  cause: NonNullable<JobRow['pauseCause']>;
  detail: { value: number; threshold: number };
  stage: NonNullable<JobRow['pauseStage']>;
}

/**
 * `running` → `waiting`(`resource`). `retry_count`·`interrupt_count`·`limit_wait_count`는 건드리지 않는다.
 * `pause_count`는 1 늘리고, 처음 자원 때문에 대기한 시각을 남긴다(60분 알림 기준).
 */
export function markJobPausedForResource(
  deps: RepoDeps,
  id: string,
  p: ResourcePauseInput,
): boolean {
  const now = deps.clock.now();
  return (
    deps.db
      .update(jobs)
      .set({
        state: 'waiting',
        waitReason: 'resource',
        portSlot: null,
        pauseCause: p.cause,
        pauseDetailJson: JSON.stringify(p.detail),
        pauseStage: p.stage,
        pausedAt: now,
        pauseCount: sql`${jobs.pauseCount} + 1`,
        resourceWaitSinceAt: sql`COALESCE(${jobs.resourceWaitSinceAt}, ${now})`,
      })
      .where(and(eq(jobs.id, id), eq(jobs.state, 'running')))
      .run().changes === 1
  );
}

/** 자원 일시정지 때문에 `waiting`인 작업(재개 후보). */
export function listResourcePausedJobs(deps: RepoDeps): JobRow[] {
  return deps.db
    .select()
    .from(jobs)
    .where(and(eq(jobs.state, 'waiting'), eq(jobs.waitReason, 'resource')))
    .all();
}

/**
 * `waiting`(`resource`) → `queued`. 재개 직후 보호 시간(`protectedUntilAt`)을 건다. `paused_at`·`pause_cause`는
 * 남겨 두어(정렬 그룹 2) 배정 순서에서 앞서게 한다. 배정되면(`markJobRunning`) 대기 시작 시각이 지워진다.
 */
export function resumeResourcePausedJob(
  deps: RepoDeps,
  id: string,
  protectedUntilAt: number,
): boolean {
  return (
    deps.db
      .update(jobs)
      .set({ state: 'queued', waitReason: null, protectedUntilAt, queuedAt: deps.clock.now() })
      .where(and(eq(jobs.id, id), eq(jobs.state, 'waiting'), eq(jobs.waitReason, 'resource')))
      .run().changes === 1
  );
}

/** 장기 대기 승격(19 8.2절). 이미 승격됐으면 false. */
export function promoteJob(deps: RepoDeps, id: string): boolean {
  return (
    deps.db
      .update(jobs)
      .set({ promotedAt: deps.clock.now() })
      .where(and(eq(jobs.id, id), isNull(jobs.promotedAt)))
      .run().changes === 1
  );
}

/** 재개된 작업이 다시 `running`이 된 직후 보호 시간을 건다(승격 작업은 15분, 19 8.2절). */
export function setJobProtectedUntil(deps: RepoDeps, id: string, until: number | null): void {
  deps.db.update(jobs).set({ protectedUntilAt: until }).where(eq(jobs.id, id)).run();
}

/** 자원 대기가 끝나(재개 배정) 일시정지 표시를 지운다. `pause_count`·`promoted_at`은 유지한다. */
export function clearResourcePauseMark(deps: RepoDeps, id: string): void {
  deps.db
    .update(jobs)
    .set({ pauseCause: null, pauseDetailJson: null, pauseStage: null, pausedAt: null })
    .where(eq(jobs.id, id))
    .run();
}

/** 프로젝트의 진행 중·대기 중 작업(`queued`·`running`·`waiting`) */
export function listActiveJobsByProject(deps: RepoDeps, projectId: string): JobRow[] {
  return deps.db
    .select()
    .from(jobs)
    .where(
      and(
        eq(jobs.projectId, projectId),
        or(eq(jobs.state, 'queued'), eq(jobs.state, 'running'), eq(jobs.state, 'waiting')),
      ),
    )
    .orderBy(asc(jobs.createdAt), asc(jobs.id))
    .all();
}

/** 18 4.4절: 관리자가 하위 티켓 역할을 바꾸면 아직 시작하지 않은 작업의 역할도 바꾼다(실행 중인 run은 그대로, 다음 run부터 적용). */
export function setQueuedJobPersona(
  deps: RepoDeps,
  ticketId: string,
  persona: JobRow['persona'],
): number {
  return deps.db
    .update(jobs)
    .set({ persona })
    .where(
      and(
        eq(jobs.ticketId, ticketId),
        eq(jobs.resource, 'ai'),
        or(eq(jobs.state, 'queued'), eq(jobs.state, 'waiting')),
      ),
    )
    .run().changes;
}
