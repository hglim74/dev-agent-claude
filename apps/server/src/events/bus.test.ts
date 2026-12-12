import { describe, expect, it } from 'vitest';
import { EventBus } from './bus.js';

describe('EventBus', () => {
  it('id는 단조 증가하고 구독자에게 전달된다', () => {
    const bus = new EventBus({ now: () => 5 });
    const got: number[] = [];
    const off = bus.subscribe((e) => got.push(e.id));
    bus.publish({ type: 'a' });
    bus.publish({ type: 'b', ticketId: 't1' });
    off();
    bus.publish({ type: 'c' });
    expect(got).toEqual([1, 2]);
    expect(bus.listenerCount).toBe(0);
    expect(bus.lastId).toBe(3);
  });

  it('리스너 예외는 다른 리스너와 발행자에게 영향이 없다', () => {
    const errors: unknown[] = [];
    const bus = new EventBus({ now: () => 1, onListenerError: (e) => errors.push(e) });
    const got: string[] = [];
    bus.subscribe(() => {
      throw new Error('x');
    });
    bus.subscribe((e) => got.push(e.type));
    bus.publish({ type: 'ok' });
    expect(got).toEqual(['ok']);
    expect(errors).toHaveLength(1);
  });

  it('replaySince는 보관 범위 안이면 gap 없이, 벗어나면 gap=true로 돌려 준다', () => {
    const bus = new EventBus({ now: () => 1, bufferSize: 3 });
    expect(bus.replaySince(0)).toEqual({ events: [], gap: false });
    for (let i = 0; i < 5; i++) bus.publish({ type: `e${i}` });
    const ok = bus.replaySince(3);
    expect(ok.events.map((e) => e.id)).toEqual([4, 5]);
    expect(ok.gap).toBe(false);
    expect(bus.replaySince(1).gap).toBe(true);
    expect(bus.replaySince(5).events).toEqual([]);
  });
});
