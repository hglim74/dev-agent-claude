import { and, asc, eq, sql } from 'drizzle-orm';
import type { MeetingRole } from '@devserver/shared';
import { meetingMessages, meetingRuns } from '../schema/index.js';
import type { RepoDeps } from './deps.js';
import type { MeetingMessageRow } from './meeting.js';

// 07 3.12절·08 13절: 미팅 run(역할 응답·정리 1건 = claude 1회)과 AI 발언의 상태 갱신.
// 같은 방은 한 번에 1개만 `running`이다(부분 유일 인덱스 `ux_meeting_runs_room_running`).

export type MeetingRunRow = typeof meetingRuns.$inferSelect;

export interface CreateMeetingRunInput {
  roomId: string;
  projectId: string;
  purpose: MeetingRunRow['purpose'];
  role?: MeetingRole | null;
  triggerMessageId?: string | null;
}

export function createMeetingRun(deps: RepoDeps, input: CreateMeetingRunInput): MeetingRunRow {
  return deps.db
    .insert(meetingRuns)
    .values({
      id: deps.ids.next(),
      roomId: input.roomId,
      projectId: input.projectId,
      purpose: input.purpose,
      role: input.purpose === 'reply' ? (input.role ?? null) : null,
      triggerMessageId: input.purpose === 'reply' ? (input.triggerMessageId ?? null) : null,
      queuedAt: deps.clock.now(),
    })
    .returning()
    .get();
}

export function getMeetingRun(deps: RepoDeps, id: string): MeetingRunRow | undefined {
  return deps.db.select().from(meetingRuns).where(eq(meetingRuns.id, id)).get();
}

export function listMeetingRuns(deps: RepoDeps, roomId: string): MeetingRunRow[] {
  return deps.db
    .select()
    .from(meetingRuns)
    .where(eq(meetingRuns.roomId, roomId))
    .orderBy(asc(meetingRuns.queuedAt), sql`rowid`)
    .all();
}

/** 방의 `queued`·`running` run 수(purpose를 주면 그 종류만). */
export function countActiveMeetingRuns(
  deps: RepoDeps,
  roomId: string,
  purpose?: MeetingRunRow['purpose'],
): number {
  const conds = [
    eq(meetingRuns.roomId, roomId),
    sql`${meetingRuns.status} in ('queued','running')`,
  ];
  if (purpose) conds.push(eq(meetingRuns.purpose, purpose));
  const r = deps.db
    .select({ n: sql<number>`count(*)` })
    .from(meetingRuns)
    .where(and(...conds))
    .get();
  return r?.n ?? 0;
}

/** 방에서 가장 오래된 `queued` run(FIFO). 같은 시각이면 등록 순서(id)로 가른다. */
export function nextQueuedMeetingRun(deps: RepoDeps, roomId: string): MeetingRunRow | undefined {
  return deps.db
    .select()
    .from(meetingRuns)
    .where(and(eq(meetingRuns.roomId, roomId), eq(meetingRuns.status, 'queued')))
    .orderBy(asc(meetingRuns.queuedAt), sql`rowid`)
    .limit(1)
    .get();
}

/** `queued` → `running`. 이미 다른 run이 실행 중이거나 상태가 바뀌었으면 undefined. */
export function startMeetingRun(
  deps: RepoDeps,
  id: string,
  patch: { logDir: string; model?: string | null; configJson?: string | null },
): MeetingRunRow | undefined {
  try {
    return deps.db
      .update(meetingRuns)
      .set({
        status: 'running',
        waitReason: null,
        startedAt: deps.clock.now(),
        logDir: patch.logDir,
        model: patch.model ?? null,
        configJson: patch.configJson ?? null,
      })
      .where(and(eq(meetingRuns.id, id), eq(meetingRuns.status, 'queued')))
      .returning()
      .get();
  } catch (err) {
    if (err instanceof Error && /UNIQUE constraint failed/i.test(err.message)) return undefined;
    throw err;
  }
}

export interface FinishMeetingRunInput {
  status: 'ok' | 'failed' | 'timeout' | 'canceled' | 'interrupted';
  interruptReason?: MeetingRunRow['interruptReason'];
  exitCode?: number | null;
  failureSummary?: string | null;
  inputTokens?: number | null;
  outputTokens?: number | null;
  costUsd?: number | null;
}

export function finishMeetingRun(
  deps: RepoDeps,
  id: string,
  input: FinishMeetingRunInput,
): MeetingRunRow | undefined {
  return deps.db
    .update(meetingRuns)
    .set({
      status: input.status,
      interruptReason: input.status === 'interrupted' ? (input.interruptReason ?? 'server') : null,
      exitCode: input.exitCode ?? null,
      failureSummary: input.failureSummary ?? null,
      inputTokens: input.inputTokens ?? null,
      outputTokens: input.outputTokens ?? null,
      costUsd: input.costUsd ?? null,
      endedAt: deps.clock.now(),
    })
    .where(and(eq(meetingRuns.id, id), eq(meetingRuns.status, 'running')))
    .returning()
    .get();
}

/** 시작 전 취소(`queued` → `canceled`). */
export function cancelQueuedMeetingRun(deps: RepoDeps, id: string): MeetingRunRow | undefined {
  return deps.db
    .update(meetingRuns)
    .set({ status: 'canceled', endedAt: deps.clock.now() })
    .where(and(eq(meetingRuns.id, id), eq(meetingRuns.status, 'queued')))
    .returning()
    .get();
}

export interface MeetingMessagePatch {
  status?: MeetingMessageRow['status'];
  body?: string;
  stopReason?: MeetingMessageRow['stopReason'];
  truncated?: boolean;
  contextTrimmed?: boolean;
  runId?: string | null;
  /** 종료 상태(done·partial·failed)로 바꿀 때 완료 시각을 남긴다 */
  completed?: boolean;
}

export function updateMeetingMessage(
  deps: RepoDeps,
  id: string,
  patch: MeetingMessagePatch,
): MeetingMessageRow | undefined {
  const set: Partial<typeof meetingMessages.$inferInsert> = {};
  if (patch.status !== undefined) set.status = patch.status;
  if (patch.body !== undefined) set.body = patch.body;
  if (patch.stopReason !== undefined) set.stopReason = patch.stopReason;
  if (patch.truncated !== undefined) set.truncated = patch.truncated ? 1 : 0;
  if (patch.contextTrimmed !== undefined) set.contextTrimmed = patch.contextTrimmed ? 1 : 0;
  if (patch.runId !== undefined) set.runId = patch.runId;
  if (patch.completed) set.completedAt = deps.clock.now();
  if (Object.keys(set).length === 0)
    return deps.db.select().from(meetingMessages).where(eq(meetingMessages.id, id)).get();
  return deps.db
    .update(meetingMessages)
    .set(set)
    .where(eq(meetingMessages.id, id))
    .returning()
    .get();
}

/** `pending`인 관리자 발언(응답 대기)을 오래된 순으로. */
export function listPendingAdminMessages(deps: RepoDeps, roomId: string): MeetingMessageRow[] {
  return deps.db
    .select()
    .from(meetingMessages)
    .where(
      and(
        eq(meetingMessages.roomId, roomId),
        eq(meetingMessages.speaker, 'admin'),
        eq(meetingMessages.status, 'pending'),
      ),
    )
    .orderBy(asc(meetingMessages.seq))
    .all();
}

/** 한 관리자 발언에 대한 AI 응답 발언(시도 번호 순). */
export function listRepliesOfTrigger(
  deps: RepoDeps,
  triggerMessageId: string,
): MeetingMessageRow[] {
  return deps.db
    .select()
    .from(meetingMessages)
    .where(eq(meetingMessages.triggerMessageId, triggerMessageId))
    .orderBy(asc(meetingMessages.seq))
    .all();
}

export function getMessageOfRun(deps: RepoDeps, runId: string): MeetingMessageRow | undefined {
  return deps.db.select().from(meetingMessages).where(eq(meetingMessages.runId, runId)).get();
}
