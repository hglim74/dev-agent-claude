import { describe, expect, it } from 'vitest';
import { FakeClock } from '../adapters/host/clock.js';
import { SequentialIdGen } from '../adapters/host/id-gen.js';
import { openDb } from '../db/client.js';
import { runMigrations } from '../db/migrate.js';
import { purgeExpired } from '../db/repos/retention.js';
import { EventBus } from './bus.js';
import { DbEventStore } from './store.js';

async function setup() {
  const db = openDb({ file: ':memory:' });
  await runMigrations(db);
  const clock = new FakeClock();
  const bus = new EventBus({ now: () => clock.now(), store: new DbEventStore({ db: db.db }) });
  return { db, clock, bus, repo: { db: db.db, clock, ids: new SequentialIdGen() } };
}

describe('DbEventStore + EventBus', () => {
  it('id는 DB 증가 정수이고 재기동(새 버스) 뒤에도 이어진다', async () => {
    const { db, bus, clock } = await setup();
    expect(bus.publish({ type: 'a', data: { x: 1 } }).id).toBe(1);
    expect(bus.publish({ type: 'b' }).id).toBe(2);
    const again = new EventBus({ now: () => clock.now(), store: new DbEventStore({ db: db.db }) });
    expect(again.lastId).toBe(2);
    expect(again.publish({ type: 'c' }).id).toBe(3);
    const r = again.replaySince(1);
    expect(r.gap).toBe(false);
    expect(r.events.map((e) => [e.id, e.type, e.data])).toEqual([
      [2, 'b', null],
      [3, 'c', null],
    ]);
    db.close();
  });

  it('보관 기간이 지나 지워진 번호는 expired, 최신보다 큰 번호는 unknown_id', async () => {
    const { db, bus, clock, repo } = await setup();
    bus.publish({ type: 'a' });
    bus.publish({ type: 'b' });
    clock.advance(25 * 3600_000);
    bus.publish({ type: 'c' });
    purgeExpired(repo);
    expect(bus.replaySince(0)).toMatchObject({ gap: true, reason: 'expired' });
    expect(bus.replaySince(2)).toMatchObject({ gap: false });
    expect(bus.replaySince(2).events.map((e) => e.type)).toEqual(['c']);
    expect(bus.replaySince(99)).toMatchObject({ gap: true, reason: 'unknown_id' });
    // 전부 지워져도(AUTOINCREMENT 값 유지) 이전 번호는 expired, 최신 번호는 빈 재생
    clock.advance(25 * 3600_000);
    purgeExpired(repo);
    expect(bus.replaySince(1)).toMatchObject({ gap: true, reason: 'expired' });
    expect(bus.replaySince(3)).toEqual({ events: [], gap: false });
    db.close();
  });
});
