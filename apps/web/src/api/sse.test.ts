// @vitest-environment jsdom
import { QueryClient } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiClient } from './client';
import { qk } from './query-keys';
import { EventOrder, applyEvent, connectEvents } from './sse';
import type { ConnectionState } from './sse';
import { FakeEventSource } from '../test/render.js';

const stops: (() => void)[] = [];
afterEach(() => {
  for (const s of stops.splice(0)) s();
});

function setup(over: { probe?: () => Promise<boolean> } = {}) {
  FakeEventSource.instances = [];
  const qc = new QueryClient();
  const client = new ApiClient({ fetchImpl: vi.fn() as unknown as typeof fetch });
  const states: ConnectionState[] = [];
  const timers: { fn: () => void; ms: number; cancelled: boolean }[] = [];
  const stop = connectEvents({
    client,
    queryClient: qc,
    onState: (s) => states.push(s),
    createEventSource: (url) => new FakeEventSource(url),
    probeSession: over.probe ?? (() => Promise.resolve(true)),
    setTimer: (fn, ms) => {
      const t = { fn, ms, cancelled: false };
      timers.push(t);
      return () => {
        t.cancelled = true;
      };
    },
  });
  stops.push(stop);
  return { qc, states, timers, stop, es: () => FakeEventSource.instances.at(-1)! };
}

describe('EventOrder', () => {
  it('이미 적용한 id 이하는 무시한다', () => {
    const o = new EventOrder(5);
    expect(o.accept(5)).toBe(false);
    expect(o.accept(4)).toBe(false);
    expect(o.accept(6)).toBe(true);
    expect(o.value).toBe(6);
    o.reset();
    expect(o.accept(1)).toBe(true);
  });
});

describe('applyEvent', () => {
  it('system.updated는 상태 쿼리를 바로 채운다', () => {
    const qc = new QueryClient();
    applyEvent(qc, 'system.updated', { data: { dispatchPaused: true } });
    expect(qc.getQueryData(qk.systemStatus)).toEqual({ dispatchPaused: true });
  });
  it('notification.created는 읽지 않은 수를 갱신한다', () => {
    const qc = new QueryClient();
    applyEvent(qc, 'notification.created', { data: { unreadCount: 7 } });
    expect(qc.getQueryData(qk.notifications)).toEqual({ unreadCount: 7 });
  });
  it('ticket.updated는 응답 대기·티켓 쿼리를 무효화한다', () => {
    const qc = new QueryClient();
    qc.setQueryData(qk.inbox, { count: 1 });
    applyEvent(qc, 'ticket.updated', null);
    expect(qc.getQueryState(qk.inbox)?.isInvalidated).toBe(true);
  });
});

describe('connectEvents', () => {
  it('열리면 open, 최신 이벤트 번호로 구독한다', () => {
    const { states, es } = setup();
    expect(es().url).toContain('/api/v1/events');
    es().open();
    expect(states).toContain('open');
  });

  it('같은 id의 이벤트는 한 번만 적용하고 reset은 전체를 다시 읽는다', () => {
    const { qc, es } = setup();
    qc.setQueryData(['x'], 1);
    es().open();
    es().emit('notification.created', { data: { unreadCount: 1 } }, 10);
    es().emit('notification.created', { data: { unreadCount: 99 } }, 10);
    expect(qc.getQueryData(qk.notifications)).toEqual({ unreadCount: 1 });
    es().emit('reset', { reason: 'expired' });
    expect(qc.getQueryState(['x'])?.isInvalidated).toBe(true);
  });

  it('5초 넘게 끊기면 down, 다시 열리면 지운다', () => {
    const { states, timers, es } = setup();
    es().onerror?.({});
    const down = timers.find((t) => t.ms === 5000)!;
    down.fn();
    expect(states.at(-1)).toBe('down');
    es().open();
    expect(states.at(-1)).toBe('open');
  });

  it('닫힌 연결에서 세션이 만료(401)면 unauthenticated', async () => {
    const { states, es } = setup({ probe: () => Promise.resolve(false) });
    es().readyState = 2;
    es().onerror?.({});
    await vi.waitFor(() => expect(states.at(-1)).toBe('unauthenticated'));
  });

  it('닫힌 연결인데 세션이 살아 있으면 too_many_streams로 보고 30초 조회로 대신한다', async () => {
    const { states, timers, qc, es } = setup();
    qc.setQueryData(['x'], 1);
    es().readyState = 2;
    es().onerror?.({});
    await vi.waitFor(() => expect(states.at(-1)).toBe('too_many_streams'));
    expect(timers.some((t) => t.ms === 30_000 && !t.cancelled)).toBe(true);
    expect(qc.getQueryState(['x'])?.isInvalidated).toBe(true);
  });

  it('stop은 연결을 닫는다', () => {
    const { stop, es } = setup();
    const current = es();
    stop();
    expect(current.closed).toBe(true);
  });

  it('화면이 다시 보이면 끊긴 연결을 즉시 다시 연다', () => {
    const { states, es } = setup();
    es().onerror?.({});
    const before = FakeEventSource.instances.length;
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
    expect(FakeEventSource.instances.length).toBe(before + 1);
    expect(states).toEqual([]);
  });
});
