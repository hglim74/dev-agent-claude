import type { QueryClient } from '@tanstack/react-query';
import type { ApiClient } from './client';
import { qk } from './query-keys';
import type { SystemStatus } from './types';

// 13 9절: 앱 전체가 `GET /events` SSE 1개를 열고 쿼리 캐시를 갱신한다.

export type ConnectionState =
  'connecting' | 'open' | 'down' | 'too_many_streams' | 'unauthenticated';

export interface EventSourceLike {
  readyState: number;
  onopen: ((ev: unknown) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  addEventListener(
    type: string,
    listener: (ev: { data?: string; lastEventId?: string }) => void,
  ): void;
  close(): void;
}
export type EventSourceFactory = (url: string) => EventSourceLike;

export interface SseOptions {
  client: ApiClient;
  queryClient: QueryClient;
  onState: (state: ConnectionState) => void;
  createEventSource?: EventSourceFactory;
  /** 세션이 살아 있는지 확인한다(끊김 원인 구분). 401이면 false. */
  probeSession: () => Promise<boolean>;
  /** 연결이 끊긴 채 이 시간이 지나면 배너를 보여 준다(기본 5초). */
  downAfterMs?: number;
  /** 429 뒤 폴링·재연결 간격(기본 30초) */
  pollMs?: number;
  /** 시험용 타이머 교체 */
  setTimer?: (fn: () => void, ms: number) => () => void;
}

/** 이벤트 종류별로 어떤 쿼리를 무효화하거나 직접 채울지(13 9절). */
export const EVENT_TYPES = [
  'comment.created',
  'comment.updated',
  'ticket.created',
  'ticket.updated',
  'decision.updated',
  'approval.updated',
  'job.updated',
  'run.updated',
  'command.updated',
  'release.updated',
  'project.updated',
  'wizard.updated',
  'spec.changed',
  'settings.updated',
  'notification.created',
  'notification.read',
  'system.updated',
  'cleanup.updated',
  'incident.updated',
  'apply.updated',
  'meeting.room.updated',
  'meeting.message.created',
  'meeting.message.updated',
  'meeting.message.delta',
  'meeting.run.updated',
  'meeting.summary.created',
  'meeting.item.updated',
] as const;

function parse(data: string | undefined): Record<string, unknown> | null {
  if (!data) return null;
  try {
    const v: unknown = JSON.parse(data);
    return typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** 적용한 마지막 이벤트 번호 이하는 무시한다(9절). 순수 함수라 따로 시험한다. */
export class EventOrder {
  private last = 0;
  constructor(initial = 0) {
    this.last = initial;
  }
  accept(id: number): boolean {
    if (!Number.isFinite(id)) return true;
    if (id <= this.last) return false;
    this.last = id;
    return true;
  }
  reset(to = 0): void {
    this.last = to;
  }
  get value(): number {
    return this.last;
  }
}

export function applyEvent(
  qc: QueryClient,
  type: string,
  envelope: Record<string, unknown> | null,
): void {
  const payload =
    envelope && typeof envelope.data === 'object' && envelope.data !== null
      ? (envelope.data as Record<string, unknown>)
      : null;
  switch (type) {
    case 'system.updated': {
      // 페이로드가 `SystemStatus` 전체다.
      if (payload)
        qc.setQueryData<SystemStatus>(qk.systemStatus, payload as unknown as SystemStatus);
      else void qc.invalidateQueries({ queryKey: qk.systemStatus });
      void qc.invalidateQueries({ queryKey: ['system'] });
      return;
    }
    case 'notification.created':
    case 'notification.read': {
      const n = payload && typeof payload.unreadCount === 'number' ? payload.unreadCount : null;
      if (n !== null) qc.setQueryData(qk.notifications, { unreadCount: n });
      else void qc.invalidateQueries({ queryKey: qk.notifications });
      void qc.invalidateQueries({ queryKey: ['notifications'] });
      return;
    }
    case 'project.updated':
      void qc.invalidateQueries({ queryKey: qk.projects });
      void qc.invalidateQueries({ queryKey: ['project'] });
      return;
    case 'decision.updated':
    case 'approval.updated':
    case 'ticket.created':
    case 'ticket.updated':
      void qc.invalidateQueries({ queryKey: qk.inbox });
      void qc.invalidateQueries({ queryKey: ['tickets'] });
      void qc.invalidateQueries({ queryKey: ['dashboard'] });
      return;
    case 'run.updated':
    case 'job.updated':
    case 'command.updated':
    case 'cleanup.updated':
    case 'incident.updated':
    case 'apply.updated':
      void qc.invalidateQueries({ queryKey: [type.split('.')[0] ?? type] });
      void qc.invalidateQueries({ queryKey: ['dashboard'] });
      return;
    default:
      // 나머지는 해당 화면이 자기 키 접두로 구독한다(`[type 접두]`).
      void qc.invalidateQueries({ queryKey: [type.split('.')[0] ?? type] });
  }
}

/** SSE 연결을 열고 닫는 함수를 돌려준다. */
export function connectEvents(o: SseOptions): () => void {
  const downAfter = o.downAfterMs ?? 5000;
  const pollMs = o.pollMs ?? 30_000;
  const setTimer =
    o.setTimer ??
    ((fn, ms) => {
      const t = setTimeout(fn, ms);
      return () => clearTimeout(t);
    });
  const make: EventSourceFactory =
    o.createEventSource ?? ((url) => new EventSource(url) as unknown as EventSourceLike);

  const order = new EventOrder(Number(o.client.latestEventId ?? 0) || 0);
  let es: EventSourceLike | null = null;
  let stopped = false;
  let cancelDown: (() => void) | null = null;
  let cancelPoll: (() => void) | null = null;
  let state: ConnectionState = 'connecting';

  const emit = (s: ConnectionState): void => {
    if (state === s) return;
    state = s;
    o.onState(s);
  };

  const clearDown = (): void => {
    cancelDown?.();
    cancelDown = null;
  };

  const open = (): void => {
    if (stopped) return;
    const lastId = order.value || Number(o.client.latestEventId ?? 0) || 0;
    const url = o.client.url('/events', lastId ? { lastEventId: lastId } : undefined);
    const source = make(url);
    es = source;
    source.onopen = () => {
      clearDown();
      cancelPoll?.();
      cancelPoll = null;
      emit('open');
    };
    const handle = (type: string) => (ev: { data?: string; lastEventId?: string }) => {
      const id = Number(ev.lastEventId);
      if (ev.lastEventId && !order.accept(id)) return;
      applyEvent(o.queryClient, type, parse(ev.data));
    };
    for (const t of EVENT_TYPES) source.addEventListener(t, handle(t));
    source.addEventListener('reset', () => {
      order.reset(0);
      void o.queryClient.invalidateQueries();
    });
    source.onerror = () => {
      if (stopped) return;
      if (!cancelDown && state !== 'too_many_streams') {
        cancelDown = setTimer(() => {
          cancelDown = null;
          if (!stopped && state !== 'open') emit('down');
        }, downAfter);
      }
      // 브라우저가 스스로 재연결 중(CONNECTING=0)이면 기다린다. 닫혔다면(CLOSED=2) 원인을 확인한다.
      if (source.readyState === 2) {
        source.close();
        void diagnose();
      }
    };
  };

  const diagnose = async (): Promise<void> => {
    let alive = true;
    try {
      alive = await o.probeSession();
    } catch {
      alive = true;
    }
    if (stopped) return;
    if (!alive) {
      clearDown();
      emit('unauthenticated');
      return;
    }
    // 세션은 살아 있는데 연결이 거절됨 → `429 too_many_streams`로 보고 30초 간격 조회로 대신한다.
    emit('too_many_streams');
    clearDown();
    const tick = (): void => {
      if (stopped) return;
      void o.queryClient.invalidateQueries();
      cancelPoll = setTimer(() => {
        cancelPoll = null;
        es?.close();
        open();
        // 다시 열리지 않으면 `onerror`→`diagnose`가 같은 흐름을 반복한다.
        cancelPoll = setTimer(tick, pollMs);
      }, pollMs);
    };
    tick();
  };

  const onVisible = (): void => {
    if (stopped || typeof document === 'undefined' || document.visibilityState !== 'visible')
      return;
    if (state === 'open') return;
    es?.close();
    clearDown();
    cancelPoll?.();
    cancelPoll = null;
    emit('connecting');
    open();
  };
  if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisible);

  open();

  return () => {
    stopped = true;
    clearDown();
    cancelPoll?.();
    es?.close();
    if (typeof document !== 'undefined')
      document.removeEventListener('visibilitychange', onVisible);
  };
}
