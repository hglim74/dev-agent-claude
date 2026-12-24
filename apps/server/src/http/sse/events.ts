import { eq } from 'drizzle-orm';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Masker } from '../../config/secrets/index.js';
import type { RepoDeps } from '../../db/repos/deps.js';
import { tickets } from '../../db/schema/index.js';
import type { AppEvent, EventBus } from '../../events/bus.js';
import { parseWith } from '../errors.js';
import type { StreamRegistry } from './channel.js';
import { SseChannel, type SseTimers } from './channel.js';

// 12 10.1·10.2절 `GET /events`: 이벤트 버스 → SSE. `Last-Event-ID`로 누락 없이 재생하고,
// 재전송할 수 없으면(24시간 경과·알 수 없는 번호) `reset`을 먼저 보낸다.

export interface EventStreamDeps {
  repo: RepoDeps;
  bus: EventBus;
  timers: SseTimers;
  registry: StreamRegistry;
  masker?: Masker;
  /** 세션 유효성(인증을 쓸 때만). 만료·폐기되면 60초 안에 끊는다. */
  isSessionActive?: (sessionId: string) => boolean;
}

const querySchema = z.object({
  projectId: z.string().min(1).max(100).optional(),
  ticketId: z.string().min(1).max(100).optional(),
  meetingId: z.string().min(1).max(100).optional(),
  lastEventId: z.string().max(40).optional(),
});

const MAX_ANCESTOR_DEPTH = 8;

/** 헤더·질의의 재연결 번호. 비어 있으면 null, 정수가 아니면 NaN. */
export function parseLastEventId(value: string | undefined): number | null {
  if (value === undefined || value.trim() === '') return null;
  return /^\d{1,15}$/.test(value.trim()) ? Number(value.trim()) : Number.NaN;
}

/** 이 티켓이 `ancestor`이거나 그 하위(재귀)인지. 조회 결과는 연결 안에서 캐시한다. */
class TicketScope {
  private readonly parentOf = new Map<string, string | null>();

  constructor(
    private readonly repo: RepoDeps,
    private readonly root: string,
  ) {}

  private parent(id: string): string | null {
    const hit = this.parentOf.get(id);
    if (hit !== undefined) return hit;
    const row = this.repo.db
      .select({ parentId: tickets.parentId })
      .from(tickets)
      .where(eq(tickets.id, id))
      .get();
    const p = row?.parentId ?? null;
    this.parentOf.set(id, p);
    return p;
  }

  includes(ticketId: string | null): boolean {
    let cur = ticketId;
    for (let i = 0; cur && i <= MAX_ANCESTOR_DEPTH; i++) {
      if (cur === this.root) return true;
      cur = this.parent(cur);
    }
    return false;
  }
}

/** `meeting.*` 이벤트가 가리키는 방 ID. 알 수 없으면 null */
function meetingRoomOf(e: AppEvent): string | null {
  const data = e.data as Record<string, { roomId?: unknown; id?: unknown } | undefined> | null;
  if (!data) return null;
  const roomId = data.message?.roomId ?? data.run?.roomId ?? data.item?.roomId ?? data.room?.id;
  return typeof roomId === 'string' ? roomId : null;
}

export function registerEventStream(api: FastifyInstance, d: EventStreamDeps): void {
  api.get('/events', async (request, reply) => {
    const q = parseWith(querySchema, request.query);
    const headerId = request.headers['last-event-id'];
    const lastId = parseLastEventId(
      typeof headerId === 'string' && headerId !== '' ? headerId : q.lastEventId,
    );

    const sessionKey = sessionKeyOf(request);
    const release = d.registry.acquire(sessionKey);
    const sessionId = request.authSession?.id;
    const ch = SseChannel.open(request, reply, {
      timers: d.timers,
      release,
      ...(sessionId && d.isSessionActive
        ? { isActive: () => d.isSessionActive?.(sessionId) ?? true }
        : {}),
    });

    const meetingId = q.meetingId;
    const scope = q.ticketId ? new TicketScope(d.repo, q.ticketId) : null;
    const accepts = (e: AppEvent): boolean => {
      // 미팅 필터: 그 방의 `meeting.*` 이벤트만(방 ID는 이벤트 데이터의 message·room·run·item에서 읽는다)
      if (meetingId) return e.type.startsWith('meeting.') && meetingRoomOf(e) === meetingId;
      if (scope) return scope.includes(e.ticketId ?? null);
      if (q.projectId) {
        // 프로젝트 필터: 그 프로젝트의 이벤트와, 어느 프로젝트에도 속하지 않는 전역 이벤트
        return e.projectId === q.projectId || (!e.projectId && !e.ticketId);
      }
      return true;
    };
    const emit = (e: AppEvent): void => {
      const data = {
        projectId: e.projectId ?? null,
        ticketId: e.ticketId ?? null,
        at: e.at,
        data: e.data,
      };
      ch.send({
        id: e.id,
        event: e.type,
        data: JSON.stringify(d.masker ? d.masker.maskValue(data) : data),
      });
    };

    let sent = lastId ?? d.bus.lastId;
    if (lastId !== null) {
      if (Number.isNaN(lastId)) {
        sendReset(ch, d.bus.lastId, 'unknown_id');
        sent = d.bus.lastId;
      } else {
        // 재생과 구독 사이에 이벤트가 끼지 않도록 동기 구간에서 이어 붙인다.
        for (;;) {
          const r = d.bus.replaySince(sent);
          if (r.gap) {
            sendReset(ch, d.bus.lastId, r.reason ?? 'expired');
            sent = d.bus.lastId;
            break;
          }
          if (r.events.length === 0) break;
          for (const e of r.events) {
            sent = e.id;
            if (accepts(e)) emit(e);
          }
        }
      }
    }
    const off = d.bus.subscribe((e) => {
      if (e.id <= sent) return;
      sent = e.id;
      if (accepts(e)) emit(e);
    });
    ch.onClose(off);
    return reply;
  });
}

function sendReset(ch: SseChannel, id: number, reason: 'expired' | 'unknown_id'): void {
  // `id`를 현재 최신 번호로 주어 브라우저의 `Last-Event-ID`를 바로잡는다.
  ch.send({ id, event: 'reset', data: JSON.stringify({ reason }) });
}

export function sessionKeyOf(request: FastifyRequest): string {
  return request.authSession?.id ?? 'anonymous';
}
