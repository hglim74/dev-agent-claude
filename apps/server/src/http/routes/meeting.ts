import type { FastifyInstance } from 'fastify';
import {
  ApproveMeetingItemsRequestSchema,
  CreateMeetingRequestSchema,
  MEETING_LIMITS,
  MeetingListQuerySchema,
  MeetingMessagesQuerySchema,
  SendMeetingMessageRequestSchema,
  validateMeetingItemInput,
  type ApproveItemsResponse,
  type ItemResult,
  type MeetingActionItem,
  type MeetingItemInput,
} from '@devserver/shared';
import type { RepoDeps } from '../../db/repos/deps.js';
import {
  findProjectBySlug,
  getActionItem,
  getLatestMeetingSummary,
  getMeetingMessage,
  getMeetingRoom,
  getMeetingRoomByKey,
  getProject,
  getTicket,
  dismissActionItem,
  listActionItems,
  listMeetingMessages,
  listMeetingMessagesDesc,
  listMeetingRooms,
  restoreActionItem,
  type ActionItemChange,
  type MeetingActionItemRow,
  type MeetingRoomRow,
} from '../../db/repos/index.js';
import type { ProjectRow } from '../../db/repos/projects.js';
import type { EventBus } from '../../events/bus.js';
import { ServiceError } from '../../workflows/errors.js';
import {
  itemDto,
  messageDto,
  roomDto,
  type MeetingService,
} from '../../workflows/meeting-service.js';
import { ApiError, notFound, parseWith } from '../errors.js';
import { setEtag } from '../if-match.js';
import { adminId } from './helpers.js';

// 12 미팅 API(23 미팅룸): 방·발언·정리 요청·action item 확정/제외. 인증·CSRF·Idempotency는 `/api/v1` 공통 훅이 건다.
// 이벤트(`meeting.*`)는 `GET /events`로 흐른다(`projectId`·`meetingId` 필터).

export interface MeetingRouteDeps {
  repo: RepoDeps;
  bus: EventBus;
  meeting: MeetingService;
}

type Ref = { project: string; meeting: string };

function decodeSeqCursor(cursor: string): number {
  const n = /^[A-Za-z0-9_-]{1,20}$/.test(cursor)
    ? Number(Buffer.from(cursor, 'base64url').toString('utf8'))
    : Number.NaN;
  if (!Number.isInteger(n) || n < 1)
    throw new ApiError('invalid_cursor', '커서가 올바르지 않습니다.');
  return n;
}
const encodeSeqCursor = (seq: number): string => Buffer.from(String(seq)).toString('base64url');

export function registerMeetingRoutes(api: FastifyInstance, d: MeetingRouteDeps): void {
  const project = (ref: string): ProjectRow => {
    const p = getProject(d.repo, ref) ?? findProjectBySlug(d.repo, ref);
    if (!p || p.status === 'deleted') throw notFound('프로젝트를 찾을 수 없습니다.');
    return p;
  };
  const activeProject = (ref: string): ProjectRow => {
    const p = project(ref);
    if (p.status !== 'active') {
      throw new ApiError('project_not_active', '활성 프로젝트에서만 사용할 수 있습니다.');
    }
    return p;
  };
  /** 프로젝트 안에서 키 또는 ID로 방을 찾는다. 다른 프로젝트의 방은 404다. */
  const room = (p: ProjectRow, ref: string): MeetingRoomRow => {
    const r =
      getMeetingRoomByKey(d.repo, p.id, ref) ??
      (() => {
        const byId = getMeetingRoom(d.repo, ref);
        return byId && byId.projectId === p.id ? byId : undefined;
      })();
    if (!r) throw notFound('미팅룸을 찾을 수 없습니다.');
    return r;
  };
  const itemOf = (r: MeetingRoomRow, id: string): MeetingActionItemRow => {
    const it = getActionItem(d.repo, id);
    if (!it || it.roomId !== r.id) throw notFound('action item을 찾을 수 없습니다.');
    return it;
  };
  const ticketRef = (ticketId: string | null): { id: string; key: string } | null => {
    if (!ticketId) return null;
    const t = getTicket(d.repo, ticketId);
    return t ? { id: t.id, key: t.key } : null;
  };
  const toItem = (row: MeetingActionItemRow): MeetingActionItem => ({
    ...itemDto(row),
    ticketKey: ticketRef(row.ticketId)?.key ?? null,
  });
  const publishItem = (p: ProjectRow, row: MeetingActionItemRow): void => {
    d.bus.publish({
      type: 'meeting.item.updated',
      projectId: p.id,
      ticketId: null,
      data: { item: toItem(row) },
    });
  };
  const changeItem = (p: ProjectRow, change: ActionItemChange): MeetingActionItem => {
    if (!change.ok) {
      if (change.reason === 'already_linked') {
        throw new ApiError('meeting_item_linked', '이미 티켓에 연결된 항목입니다.');
      }
      throw notFound('action item을 찾을 수 없습니다.');
    }
    publishItem(p, change.item);
    return toItem(change.item);
  };

  // ---- 방 ----

  api.get<{ Params: { project: string } }>('/projects/:project/meetings', async (request) => {
    const p = project(request.params.project);
    const q = parseWith(MeetingListQuerySchema, request.query);
    const all = listMeetingRooms(d.repo, p.id);
    const open = all.filter((r) => r.status === 'open');
    return {
      items: (q.status === 'all' ? all : open).map(roomDto),
      limits: {
        openRooms: { count: open.length, max: MEETING_LIMITS.openRooms },
        totalRooms: { count: all.length, max: MEETING_LIMITS.totalRooms },
      },
    };
  });

  api.post<{ Params: { project: string } }>(
    '/projects/:project/meetings',
    { config: { idempotent: true } },
    async (request, reply) => {
      const p = activeProject(request.params.project);
      const b = parseWith(CreateMeetingRequestSchema, request.body ?? {});
      const created = d.meeting.createRoom(
        p.id,
        { title: b.title ?? null, ...(b.agenda !== undefined ? { agenda: b.agenda } : {}) },
        adminId(request),
      );
      setEtag(reply, created.updatedAt);
      return reply.code(201).send(created);
    },
  );

  api.get<{ Params: Ref }>('/projects/:project/meetings/:meeting', async (request, reply) => {
    const r = room(project(request.params.project), request.params.meeting);
    setEtag(reply, r.updatedAt);
    return roomDto(r);
  });

  // ---- 발언 ----

  api.get<{ Params: Ref }>('/projects/:project/meetings/:meeting/messages', async (request) => {
    const r = room(project(request.params.project), request.params.meeting);
    const q = parseWith(MeetingMessagesQuerySchema, request.query);
    if (q.order === 'asc') {
      const page = listMeetingMessages(d.repo, r.id, {
        limit: q.limit,
        afterSeq: q.afterSeq ?? (q.cursor ? decodeSeqCursor(q.cursor) : 0),
      });
      return {
        items: page.items.map(messageDto),
        nextCursor: page.nextAfterSeq === null ? null : encodeSeqCursor(page.nextAfterSeq),
      };
    }
    const page = listMeetingMessagesDesc(d.repo, r.id, {
      limit: q.limit,
      ...(q.cursor ? { beforeSeq: decodeSeqCursor(q.cursor) } : {}),
    });
    return {
      items: page.items.map(messageDto),
      nextCursor: page.nextAfterSeq === null ? null : encodeSeqCursor(page.nextAfterSeq),
    };
  });

  api.get<{ Params: Ref & { message: string } }>(
    '/projects/:project/meetings/:meeting/messages/:message',
    async (request) => {
      const r = room(project(request.params.project), request.params.meeting);
      const m = getMeetingMessage(d.repo, request.params.message);
      if (!m || m.roomId !== r.id) throw notFound('발언을 찾을 수 없습니다.');
      return messageDto(m);
    },
  );

  api.post<{ Params: Ref }>(
    '/projects/:project/meetings/:meeting/messages',
    { config: { idempotent: true } },
    async (request, reply) => {
      const p = activeProject(request.params.project);
      const r = room(p, request.params.meeting);
      const b = parseWith(SendMeetingMessageRequestSchema, request.body);
      const res = d.meeting.postMessage(r.id, { body: b.body, createdBy: adminId(request) });
      return reply.code(201).send(res);
    },
  );

  api.post<{ Params: Ref }>(
    '/projects/:project/meetings/:meeting/summaries',
    { config: { idempotent: true } },
    async (request, reply) => {
      const r = room(activeProject(request.params.project), request.params.meeting);
      const run = d.meeting.requestSummary(r.id);
      return reply.code(202).send({ meetingRunId: run.id, roomId: r.id });
    },
  );

  /** 정리본 조회. `{version}`은 정수 또는 `latest`. 없으면 404 */
  api.get<{ Params: Ref & { version: string } }>(
    '/projects/:project/meetings/:meeting/summaries/:version',
    async (request) => {
      const r = room(project(request.params.project), request.params.meeting);
      const latest = getLatestMeetingSummary(d.repo, r.id);
      if (!latest) throw notFound('정리본이 없습니다.');
      if (
        request.params.version !== 'latest' &&
        Number(request.params.version) !== latest.version
      ) {
        throw notFound('정리본을 찾을 수 없습니다.');
      }
      const lines = (json: string): unknown[] => {
        try {
          const v: unknown = JSON.parse(json);
          return Array.isArray(v) ? v : [];
        } catch {
          return [];
        }
      };
      return {
        id: latest.id,
        roomId: r.id,
        version: latest.version,
        coveredSeq: latest.coveredSeq,
        stale: r.lastSeq > latest.coveredSeq,
        decisions: lines(latest.decisionsJson),
        openIssues: lines(latest.openIssuesJson),
        actionItems: listActionItems(d.repo, r.id, { summaryId: latest.id }).map(toItem),
        createdAt: new Date(latest.createdAt).toISOString(),
      };
    },
  );

  // ---- action item ----

  api.get<{ Params: Ref & { item: string } }>(
    '/projects/:project/meetings/:meeting/items/:item',
    async (request) => {
      const r = room(project(request.params.project), request.params.meeting);
      return toItem(itemOf(r, request.params.item));
    },
  );

  api.post<{ Params: Ref }>(
    '/projects/:project/meetings/:meeting/items/approve',
    { config: { idempotent: true } },
    async (request) => {
      const p = activeProject(request.params.project);
      const r = room(p, request.params.meeting);
      const b = parseWith(ApproveMeetingItemsRequestSchema, request.body);
      const userId = adminId(request);
      // 방에 없는 항목이 하나라도 있으면 아무것도 처리하지 않고 404다.
      for (const input of b.items) itemOf(r, input.itemId);
      const results = b.items.map((input) => approveOne(p, r, input, userId));
      const count = (k: ItemResult['result']): number =>
        results.filter((x) => x.result === k).length;
      const body: ApproveItemsResponse = {
        results,
        createdCount: count('created'),
        skippedCount: results.length - count('created') - count('failed'),
        failedCount: count('failed'),
      };
      return body;
    },
  );

  const approveOne = (
    p: ProjectRow,
    r: MeetingRoomRow,
    input: MeetingItemInput,
    userId: string,
  ): ItemResult => {
    const base = (row: MeetingActionItemRow) => ({
      itemId: input.itemId,
      item: toItem(row),
      ticket: null as { id: string; key: string } | null,
      errors: [] as { path: string; message: string }[],
      duplicateOf: null as { id: string; key: string } | null,
      error: null as { code: string; message: string } | null,
    });
    const item = itemOf(r, input.itemId);
    if (item.state === 'linked') {
      const t = ticketRef(item.ticketId);
      return {
        ...base(item),
        result: 'already_linked',
        ticket: t,
        error: {
          code: 'meeting_item_linked',
          message: t ? `이미 ${t.key}에 연결됨` : '이미 티켓에 연결됨',
        },
      };
    }
    if (item.state === 'dismissed') return { ...base(item), result: 'not_candidate' };
    const errors = validateMeetingItemInput(input);
    if (errors.length > 0) return { ...base(item), result: 'invalid', errors };
    const dup = findDuplicateTitle(r, (input.title ?? item.title).trim());
    if (dup && input.confirmDuplicateTitle !== true) {
      return { ...base(item), result: 'needs_confirmation', duplicateOf: dup };
    }
    const { itemId: _id, ...edit } = input;
    void _id;
    try {
      const res = d.meeting.confirmActionItem(
        item.id,
        { kind: 'admin', userId },
        {
          ...(edit.title !== undefined ? { title: edit.title } : {}),
          ...(edit.description !== undefined ? { description: edit.description } : {}),
          ...(edit.type !== undefined ? { type: edit.type } : {}),
          ...(edit.priority !== undefined ? { priority: edit.priority } : {}),
        },
      );
      const fresh = getActionItem(d.repo, item.id) ?? item;
      publishItem(p, fresh);
      return {
        ...base(fresh),
        result: 'created',
        ticket: { id: res.ticketId, key: res.ticketKey },
      };
    } catch (err) {
      const fresh = getActionItem(d.repo, item.id) ?? item;
      if (err instanceof ServiceError && err.code === 'already_linked') {
        const t = ticketRef(fresh.ticketId);
        return {
          ...base(fresh),
          result: 'already_linked',
          ticket: t,
          error: { code: 'meeting_item_linked', message: err.message },
        };
      }
      if (err instanceof ServiceError && err.code === 'validation_failed') {
        return { ...base(fresh), result: 'invalid', errors: err.details };
      }
      // 확정 서비스가 사유를 항목에 남기고 던진 경우: 그 항목만 실패로 알리고 나머지는 계속한다.
      const message = err instanceof ServiceError ? err.message : '티켓을 만들지 못했습니다.';
      return {
        ...base(fresh),
        result: 'failed',
        error: { code: 'ticket_create_failed', message },
      };
    }
  };

  /** 같은 방의 연결된 항목 중 같은 제목(원본·승인값, 공백·대소문자 무시)이 있으면 그 티켓 */
  const findDuplicateTitle = (
    r: MeetingRoomRow,
    title: string,
  ): { id: string; key: string } | null => {
    const norm = (s: string): string => s.trim().toLowerCase();
    const want = norm(title);
    for (const it of listActionItems(d.repo, r.id, { state: 'linked' })) {
      let approvedTitle: string | null = null;
      try {
        const a = it.approvedJson ? (JSON.parse(it.approvedJson) as { title?: unknown }) : null;
        if (typeof a?.title === 'string') approvedTitle = a.title;
      } catch {
        approvedTitle = null;
      }
      if (norm(it.title) === want || (approvedTitle !== null && norm(approvedTitle) === want)) {
        return ticketRef(it.ticketId);
      }
    }
    return null;
  };

  api.post<{ Params: Ref & { item: string } }>(
    '/projects/:project/meetings/:meeting/items/:item/dismiss',
    async (request) => {
      const p = project(request.params.project);
      const item = itemOf(room(p, request.params.meeting), request.params.item);
      return changeItem(p, dismissActionItem(d.repo, item.id));
    },
  );

  api.post<{ Params: Ref & { item: string } }>(
    '/projects/:project/meetings/:meeting/items/:item/restore',
    async (request) => {
      const p = project(request.params.project);
      const item = itemOf(room(p, request.params.meeting), request.params.item);
      return changeItem(p, restoreActionItem(d.repo, item.id));
    },
  );
}
