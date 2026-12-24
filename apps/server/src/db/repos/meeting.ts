import { and, asc, desc, eq, gt, lt, sql } from 'drizzle-orm';
import {
  MEETING_LIMITS,
  type MeetingItemTicketType,
  type MeetingMessageRole,
  type MeetingRoomStatus,
  type Priority,
} from '@devserver/shared';
import {
  meetingActionItems,
  meetingMessages,
  meetingRooms,
  meetingSummaries,
  projects,
} from '../schema/index.js';
import type { RepoDeps } from './deps.js';

// 07 3.12절·23: 미팅룸·발언·action item 조회·저장. 한도·중복 방지는 DB 제약과 함께 여기서도 확인한다.

export type MeetingRoomRow = typeof meetingRooms.$inferSelect;
export type MeetingMessageRow = typeof meetingMessages.$inferSelect;
export type MeetingSummaryRow = typeof meetingSummaries.$inferSelect;
export type MeetingActionItemRow = typeof meetingActionItems.$inferSelect;

export type MeetingRepoErrorCode =
  | 'project_not_found'
  | 'room_not_found'
  | 'summary_not_found'
  | 'open_room_limit'
  | 'total_room_limit'
  | 'room_closed'
  | 'message_limit';

export class MeetingRepoError extends Error {
  constructor(
    readonly code: MeetingRepoErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'MeetingRepoError';
  }
}

// ---- 방 ----

export interface CreateMeetingRoomInput {
  projectId: string;
  title: string;
  agenda?: string;
  createdBy?: string | null;
}

/** 번호를 projects.next_meeting_no에서 할당하고 한도를 확인해 한 트랜잭션으로 만든다. 키는 `<접두어>-M<번호>`. */
export function createMeetingRoom(deps: RepoDeps, input: CreateMeetingRoomInput): MeetingRoomRow {
  return deps.db.transaction((tx) => {
    const project = tx.select().from(projects).where(eq(projects.id, input.projectId)).get();
    if (!project)
      throw new MeetingRepoError('project_not_found', `프로젝트 없음: ${input.projectId}`);
    const counts = tx
      .select({
        total: sql<number>`count(*)`,
        open: sql<number>`coalesce(sum(${meetingRooms.status} = 'open'), 0)`,
      })
      .from(meetingRooms)
      .where(eq(meetingRooms.projectId, project.id))
      .get();
    if ((counts?.total ?? 0) >= MEETING_LIMITS.totalRooms) {
      throw new MeetingRepoError('total_room_limit', '미팅룸 전체 개수 한도를 넘었습니다.');
    }
    if ((counts?.open ?? 0) >= MEETING_LIMITS.openRooms) {
      throw new MeetingRepoError('open_room_limit', '열린 미팅룸 개수 한도를 넘었습니다.');
    }
    const number = project.nextMeetingNo;
    tx.update(projects)
      .set({ nextMeetingNo: number + 1 })
      .where(eq(projects.id, project.id))
      .run();
    const now = deps.clock.now();
    return tx
      .insert(meetingRooms)
      .values({
        id: deps.ids.next(),
        projectId: project.id,
        number,
        key: `${project.ticketPrefix}-M${number}`,
        title: input.title,
        agenda: input.agenda ?? '',
        createdBy: input.createdBy ?? null,
        createdAt: now,
        updatedAt: now,
      })
      .returning()
      .get();
  });
}

export function getMeetingRoom(deps: RepoDeps, id: string): MeetingRoomRow | undefined {
  return deps.db.select().from(meetingRooms).where(eq(meetingRooms.id, id)).get();
}

/** 프로젝트 안에서 키로 조회한다. 다른 프로젝트의 방은 없는 것으로 본다. */
export function getMeetingRoomByKey(
  deps: RepoDeps,
  projectId: string,
  key: string,
): MeetingRoomRow | undefined {
  return deps.db
    .select()
    .from(meetingRooms)
    .where(and(eq(meetingRooms.projectId, projectId), eq(meetingRooms.key, key)))
    .get();
}

/** 최근 만든 순. `status`를 주면 그 상태만. */
export function listMeetingRooms(
  deps: RepoDeps,
  projectId: string,
  opts: { status?: MeetingRoomStatus } = {},
): MeetingRoomRow[] {
  const where = opts.status
    ? and(eq(meetingRooms.projectId, projectId), eq(meetingRooms.status, opts.status))
    : eq(meetingRooms.projectId, projectId);
  return deps.db
    .select()
    .from(meetingRooms)
    .where(where)
    .orderBy(desc(meetingRooms.createdAt), desc(meetingRooms.number))
    .all();
}

/** 보관(closed). 이미 보관이면 시각을 바꾸지 않는다. 방이 없으면 undefined. */
export function archiveMeetingRoom(deps: RepoDeps, id: string): MeetingRoomRow | undefined {
  const room = getMeetingRoom(deps, id);
  if (!room) return undefined;
  if (room.status === 'closed') return room;
  const now = deps.clock.now();
  return deps.db
    .update(meetingRooms)
    .set({ status: 'closed', closedAt: now, updatedAt: now })
    .where(eq(meetingRooms.id, id))
    .returning()
    .get();
}

// ---- 발언 ----

export interface AppendMeetingMessageInput {
  roomId: string;
  speaker: MeetingMessageRole;
  body: string;
  status?: MeetingMessageRow['status'];
  mentions?: string[] | null;
  createdBy?: string | null;
  /** AI 발언: 응답한 관리자 발언·시도 번호·run */
  triggerMessageId?: string | null;
  attemptNo?: number;
  runId?: string | null;
}

/** 발언을 방 마지막 순서(seq) 다음으로 붙인다. 보관된 방·발언 수 상한은 거부한다. */
export function appendMeetingMessage(
  deps: RepoDeps,
  input: AppendMeetingMessageInput,
): MeetingMessageRow {
  return deps.db.transaction((tx) => {
    const room = tx.select().from(meetingRooms).where(eq(meetingRooms.id, input.roomId)).get();
    if (!room) throw new MeetingRepoError('room_not_found', `미팅룸 없음: ${input.roomId}`);
    if (room.status === 'closed') throw new MeetingRepoError('room_closed', '보관된 미팅룸입니다.');
    if (room.lastSeq >= MEETING_LIMITS.messagesPerRoom) {
      throw new MeetingRepoError('message_limit', '발언 수 상한을 넘었습니다.');
    }
    const seq = room.lastSeq + 1;
    const now = deps.clock.now();
    tx.update(meetingRooms)
      .set({ lastSeq: seq, lastMessageAt: now })
      .where(eq(meetingRooms.id, room.id))
      .run();
    const isAdmin = input.speaker === 'admin';
    return tx
      .insert(meetingMessages)
      .values({
        id: deps.ids.next(),
        roomId: room.id,
        seq,
        speaker: input.speaker,
        body: input.body,
        status: input.status ?? 'done',
        mentionsJson: isAdmin && input.mentions ? JSON.stringify(input.mentions) : null,
        createdBy: isAdmin ? (input.createdBy ?? null) : null,
        triggerMessageId: isAdmin ? null : (input.triggerMessageId ?? null),
        attemptNo: isAdmin ? 1 : (input.attemptNo ?? 1),
        runId: input.runId ?? null,
        createdAt: now,
        completedAt: (input.status ?? 'done') === 'pending' ? null : now,
      })
      .returning()
      .get();
  });
}

export function getMeetingMessage(deps: RepoDeps, id: string): MeetingMessageRow | undefined {
  return deps.db.select().from(meetingMessages).where(eq(meetingMessages.id, id)).get();
}

export interface MeetingMessagePage {
  items: MeetingMessageRow[];
  /** 다음 쪽을 부르는 `afterSeq`. 더 없으면 null. */
  nextAfterSeq: number | null;
}

/** seq 오름차순 쪽 조회. `afterSeq` 뒤부터 `limit`개(기본 50, 최대 200). */
export function listMeetingMessages(
  deps: RepoDeps,
  roomId: string,
  opts: { afterSeq?: number; limit?: number } = {},
): MeetingMessagePage {
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);
  const rows = deps.db
    .select()
    .from(meetingMessages)
    .where(and(eq(meetingMessages.roomId, roomId), gt(meetingMessages.seq, opts.afterSeq ?? 0)))
    .orderBy(asc(meetingMessages.seq))
    .limit(limit + 1)
    .all();
  const items = rows.slice(0, limit);
  const last = items[items.length - 1];
  return { items, nextAfterSeq: rows.length > limit && last ? last.seq : null };
}

/** seq 내림차순 쪽 조회(최신부터). `beforeSeq`보다 작은 발언 `limit`개. */
export function listMeetingMessagesDesc(
  deps: RepoDeps,
  roomId: string,
  opts: { beforeSeq?: number; limit?: number } = {},
): MeetingMessagePage {
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);
  const conds = [eq(meetingMessages.roomId, roomId)];
  if (opts.beforeSeq !== undefined) conds.push(lt(meetingMessages.seq, opts.beforeSeq));
  const rows = deps.db
    .select()
    .from(meetingMessages)
    .where(and(...conds))
    .orderBy(desc(meetingMessages.seq))
    .limit(limit + 1)
    .all();
  const items = rows.slice(0, limit);
  const last = items[items.length - 1];
  return { items, nextAfterSeq: rows.length > limit && last ? last.seq : null };
}

// ---- 정리본·action item ----

export interface CreateMeetingSummaryInput {
  roomId: string;
  decisions: unknown[];
  openIssues: unknown[];
  coveredSeq: number;
  runId?: string | null;
  createdBy?: string | null;
}

/** 정리본 새 버전(1부터 +1)을 저장한다. */
export function createMeetingSummary(
  deps: RepoDeps,
  input: CreateMeetingSummaryInput,
): MeetingSummaryRow {
  return deps.db.transaction((tx) => {
    const room = tx.select().from(meetingRooms).where(eq(meetingRooms.id, input.roomId)).get();
    if (!room) throw new MeetingRepoError('room_not_found', `미팅룸 없음: ${input.roomId}`);
    const max = tx
      .select({ v: sql<number>`coalesce(max(${meetingSummaries.version}), 0)` })
      .from(meetingSummaries)
      .where(eq(meetingSummaries.roomId, room.id))
      .get();
    return tx
      .insert(meetingSummaries)
      .values({
        id: deps.ids.next(),
        roomId: room.id,
        version: (max?.v ?? 0) + 1,
        runId: input.runId ?? null,
        decisionsJson: JSON.stringify(input.decisions),
        openIssuesJson: JSON.stringify(input.openIssues),
        coveredSeq: input.coveredSeq,
        createdBy: input.createdBy ?? null,
        createdAt: deps.clock.now(),
      })
      .returning()
      .get();
  });
}

export interface ProposedActionItem {
  title: string;
  description?: string;
  suggestedType?: MeetingItemTicketType | null;
  suggestedPriority?: Priority;
  sourceMessageId?: string | null;
  evidence?: string[];
}

/** 정리본의 action item 후보를 한 번에 저장한다(item_no는 1부터). 한 건이라도 실패하면 전체 취소. */
export function proposeActionItems(
  deps: RepoDeps,
  input: { summaryId: string; items: ProposedActionItem[] },
): MeetingActionItemRow[] {
  return deps.db.transaction((tx) => {
    const summary = tx
      .select()
      .from(meetingSummaries)
      .where(eq(meetingSummaries.id, input.summaryId))
      .get();
    if (!summary)
      throw new MeetingRepoError('summary_not_found', `정리본 없음: ${input.summaryId}`);
    const now = deps.clock.now();
    return input.items.map((it, i) =>
      tx
        .insert(meetingActionItems)
        .values({
          id: deps.ids.next(),
          roomId: summary.roomId,
          summaryId: summary.id,
          itemNo: i + 1,
          sourceMessageId: it.sourceMessageId ?? null,
          evidenceJson: JSON.stringify(it.evidence ?? []),
          title: it.title,
          description: it.description ?? '',
          suggestedType: it.suggestedType ?? null,
          suggestedPriority: it.suggestedPriority ?? 'medium',
          createdAt: now,
          updatedAt: now,
        })
        .returning()
        .get(),
    );
  });
}

export function getActionItem(deps: RepoDeps, id: string): MeetingActionItemRow | undefined {
  return deps.db.select().from(meetingActionItems).where(eq(meetingActionItems.id, id)).get();
}

export function listActionItems(
  deps: RepoDeps,
  roomId: string,
  opts: { summaryId?: string; state?: MeetingActionItemRow['state'] } = {},
): MeetingActionItemRow[] {
  const conds = [eq(meetingActionItems.roomId, roomId)];
  if (opts.summaryId) conds.push(eq(meetingActionItems.summaryId, opts.summaryId));
  if (opts.state) conds.push(eq(meetingActionItems.state, opts.state));
  return deps.db
    .select()
    .from(meetingActionItems)
    .where(and(...conds))
    .orderBy(asc(meetingActionItems.summaryId), asc(meetingActionItems.itemNo))
    .all();
}

export type ActionItemChange =
  | { ok: true; item: MeetingActionItemRow }
  | { ok: false; reason: 'not_found' | 'already_linked' | 'not_candidate' };

/** 기각. candidate만 가능하고 이미 기각이면 그대로 성공(멱등). 티켓이 연결된 항목은 거부한다. */
export function dismissActionItem(deps: RepoDeps, id: string): ActionItemChange {
  return deps.db.transaction((tx) => {
    const item = tx.select().from(meetingActionItems).where(eq(meetingActionItems.id, id)).get();
    if (!item) return { ok: false, reason: 'not_found' };
    if (item.state === 'linked') return { ok: false, reason: 'already_linked' };
    if (item.state === 'dismissed') return { ok: true, item };
    const now = deps.clock.now();
    const updated = tx
      .update(meetingActionItems)
      .set({ state: 'dismissed', dismissedAt: now, updatedAt: now })
      .where(eq(meetingActionItems.id, id))
      .returning()
      .get();
    return { ok: true, item: updated };
  });
}

/** 기각 복원(dismissed → candidate). 그 밖의 상태는 거부한다. */
export function restoreActionItem(deps: RepoDeps, id: string): ActionItemChange {
  return deps.db.transaction((tx) => {
    const item = tx.select().from(meetingActionItems).where(eq(meetingActionItems.id, id)).get();
    if (!item) return { ok: false, reason: 'not_found' };
    if (item.state === 'linked') return { ok: false, reason: 'already_linked' };
    if (item.state === 'candidate') return { ok: true, item };
    const updated = tx
      .update(meetingActionItems)
      .set({ state: 'candidate', dismissedAt: null, updatedAt: deps.clock.now() })
      .where(eq(meetingActionItems.id, id))
      .returning()
      .get();
    return { ok: true, item: updated };
  });
}

export interface LinkActionItemInput {
  itemId: string;
  ticketId: string;
  /** 승인 시점의 최종 {title, description, type, priority}. */
  approved: { title: string; description: string; type: MeetingItemTicketType; priority: Priority };
  linkedBy?: string | null;
}

/**
 * 확정: 티켓 연결을 기록한다(candidate → linked). 이미 티켓이 연결된 항목은 다시 확정할 수 없다
 * (`already_linked`). 같은 티켓을 다른 항목에 연결하는 것은 DB 유일 제약이 막는다.
 */
export function linkActionItemToTicket(
  deps: RepoDeps,
  input: LinkActionItemInput,
): ActionItemChange {
  return deps.db.transaction((tx) => {
    const item = tx
      .select()
      .from(meetingActionItems)
      .where(eq(meetingActionItems.id, input.itemId))
      .get();
    if (!item) return { ok: false, reason: 'not_found' };
    if (item.state === 'linked' || item.ticketId) return { ok: false, reason: 'already_linked' };
    if (item.state !== 'candidate') return { ok: false, reason: 'not_candidate' };
    const now = deps.clock.now();
    const updated = tx
      .update(meetingActionItems)
      .set({
        state: 'linked',
        ticketId: input.ticketId,
        approvedJson: JSON.stringify(input.approved),
        linkedAt: now,
        linkedBy: input.linkedBy ?? null,
        lastError: null,
        updatedAt: now,
      })
      .where(
        and(eq(meetingActionItems.id, input.itemId), eq(meetingActionItems.state, 'candidate')),
      )
      .returning()
      .get();
    return { ok: true, item: updated };
  });
}

/** 티켓 생성 실패 사유를 남긴다(23 MTG-F9). 항목 상태는 바꾸지 않는다. */
export function recordActionItemError(
  deps: RepoDeps,
  id: string,
  error: string,
): MeetingActionItemRow | undefined {
  return deps.db
    .update(meetingActionItems)
    .set({ lastError: error, updatedAt: deps.clock.now() })
    .where(and(eq(meetingActionItems.id, id), eq(meetingActionItems.state, 'candidate')))
    .returning()
    .get();
}

/** 티켓 → 미팅 출처 조회(04 2.7절). 미팅 항목으로 만든 티켓이 아니면 undefined */
export function getTicketMeetingSource(
  deps: RepoDeps,
  ticketId: string,
):
  | {
      meetingId: string;
      meetingKey: string;
      summaryVersion: number;
      itemNo: number;
      itemId: string;
    }
  | undefined {
  return deps.db
    .select({
      meetingId: meetingRooms.id,
      meetingKey: meetingRooms.key,
      summaryVersion: meetingSummaries.version,
      itemNo: meetingActionItems.itemNo,
      itemId: meetingActionItems.id,
    })
    .from(meetingActionItems)
    .innerJoin(meetingRooms, eq(meetingRooms.id, meetingActionItems.roomId))
    .innerJoin(meetingSummaries, eq(meetingSummaries.id, meetingActionItems.summaryId))
    .where(eq(meetingActionItems.ticketId, ticketId))
    .get();
}

/** 방의 가장 최근 정리본(없으면 undefined) */
export function getLatestMeetingSummary(deps: RepoDeps, roomId: string) {
  return deps.db
    .select()
    .from(meetingSummaries)
    .where(eq(meetingSummaries.roomId, roomId))
    .orderBy(desc(meetingSummaries.version))
    .get();
}
