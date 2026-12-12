import { describe, expect, it } from 'vitest';
import { FakeClock, SystemClock } from './clock.js';
import { SequentialIdGen, UlidGen, ULID_PATTERN } from './id-gen.js';
import { FakeResourceProbe, SystemResourceProbe, parseMemAvailable } from './resource-probe.js';
import { FakeDiskProbe, SystemDiskProbe } from './disk-probe.js';
import { DiskFsRoot, MemoryFsRoot } from './fs-root.js';
import fs from 'node:fs';
import { getTestRoot } from '../../../test/harness/test-root.js';

describe('FakeClock', () => {
  it('advance가 시각을 돌리고 만기 타이머를 순서대로 실행', () => {
    const c = new FakeClock(1000);
    const log: string[] = [];
    c.setTimer(() => log.push('b'), 200);
    c.setTimer(() => log.push('a'), 100);
    const h = c.setTimer(() => log.push('x'), 150);
    h.cancel();
    c.advance(99);
    expect(log).toEqual([]);
    c.advance(101);
    expect(log).toEqual(['a', 'b']);
    expect(c.now()).toBe(1200);
    expect(c.pendingTimers).toBe(0);
  });

  it('타이머 안에서 등록한 타이머와 now()', () => {
    const c = new FakeClock(0);
    const seen: number[] = [];
    c.setTimer(() => {
      seen.push(c.now());
      c.setTimer(() => seen.push(c.now()), 50);
    }, 10);
    c.advance(100);
    expect(seen).toEqual([10, 60]);
  });

  it('sleep은 실제로 기다리지 않고 24시간을 건너뜀', async () => {
    const c = new FakeClock(0);
    let done = false;
    void c.sleep(24 * 3600_000).then(() => (done = true));
    await c.advanceAsync(24 * 3600_000 - 1);
    expect(done).toBe(false);
    await c.advanceAsync(1);
    expect(done).toBe(true);
  });

  it('음수 advance 거부, 기본 시작 시각', () => {
    expect(() => new FakeClock().advance(-1)).toThrow(RangeError);
    expect(new FakeClock().now()).toBeGreaterThan(0);
    c0();
  });
});

function c0(): void {
  const c = new FakeClock(0);
  c.setTimer(() => undefined, -5);
  c.advance(0);
  expect(c.pendingTimers).toBe(0);
}

describe('SystemClock', () => {
  it('now·setTimer·sleep', async () => {
    const c = new SystemClock();
    expect(Math.abs(c.now() - Date.now())).toBeLessThan(1000);
    let fired = false;
    c.setTimer(() => (fired = true), 1_000_000).cancel();
    await c.sleep(1);
    expect(fired).toBe(false);
    await new Promise<void>((r) => c.setTimer(r, 1));
  });
});

describe('IdGen', () => {
  it('UlidGen: 26자 Crockford, 같은 ms 안에서 단조 증가, 시간순 정렬', () => {
    const clock = new FakeClock(1_700_000_000_000);
    const g = new UlidGen(clock);
    const a = g.next();
    const b = g.next();
    expect(a).toMatch(ULID_PATTERN);
    expect(b > a).toBe(true);
    clock.advance(1);
    const c = g.next();
    expect(c > b).toBe(true);
  });

  it('SequentialIdGen: 결정적', () => {
    const g = new SequentialIdGen();
    expect(g.next()).toMatch(ULID_PATTERN);
    expect(g.next()).toBe('00000000000000000000000002');
  });
});

describe('ResourceProbe', () => {
  it('parseMemAvailable', () => {
    expect(parseMemAvailable('MemTotal: 10 kB\nMemAvailable:    2048 kB\n')).toBe(2048 * 1024);
    expect(parseMemAvailable('nothing')).toBeNull();
  });

  it('SystemResourceProbe는 실제 값을 읽음', async () => {
    const s = await new SystemResourceProbe().sample();
    expect(s.availableMemoryBytes).toBeGreaterThan(0);
    expect(s.cpuThreads).toBeGreaterThan(0);
    expect(s.loadAvg1).toBeGreaterThanOrEqual(0);
  });

  it('FakeResourceProbe는 지정·변경 가능(실제 메모리 소모 없음)', async () => {
    const p = new FakeResourceProbe({
      availableMemoryBytes: 8 * 2 ** 30,
      loadAvg1: 1,
      cpuThreads: 12,
    });
    expect((await p.sample()).availableMemoryBytes).toBe(8 * 2 ** 30);
    p.set({ availableMemoryBytes: 2 ** 30 });
    expect(await p.sample()).toEqual({
      availableMemoryBytes: 2 ** 30,
      loadAvg1: 1,
      cpuThreads: 12,
    });
  });
});

describe('DiskProbe', () => {
  it('SystemDiskProbe는 임시 폴더의 여유 공간을 읽음', async () => {
    expect(await new SystemDiskProbe().freeBytes(process.env.HOME!)).toBeGreaterThan(0);
  });

  it('FakeDiskProbe는 가장 긴 접두어 우선', async () => {
    const d = new FakeDiskProbe(100);
    d.set('/data', 50);
    d.set('/data/cache', 5);
    expect(await d.freeBytes('/data/x')).toBe(50);
    expect(await d.freeBytes('/data/cache/y')).toBe(5);
    expect(await d.freeBytes('/database')).toBe(100);
    d.setDefault(7);
    expect(await d.freeBytes('/other')).toBe(7);
  });
});

describe('FsRoot', () => {
  it('DiskFsRoot: 임시 폴더 생성·해제, 밖 경로 거부', async () => {
    const r = await DiskFsRoot.create(getTestRoot().root);
    expect(r.root).toMatch(/^\/tmp\/devserver-test-.+\/devserver-test-/);
    expect(fs.existsSync(r.root)).toBe(true);
    expect(r.resolve('a', 'b')).toBe(`${r.root}/a/b`);
    expect(() => r.resolve('..', 'x')).toThrow();
    expect(r.contains(r.root)).toBe(true);
    expect(r.contains('/etc')).toBe(false);
    await r.dispose();
    expect(fs.existsSync(r.root)).toBe(false);
  });

  it('MemoryFsRoot', () => {
    const r = new MemoryFsRoot();
    r.write('a.txt', '1');
    r.write('b/c.txt', '2');
    expect(r.read('a.txt')).toBe('1');
    expect(r.exists('b/c.txt')).toBe(true);
    expect(r.list()).toHaveLength(2);
    expect(r.remove('a.txt')).toBe(true);
    expect(r.exists('a.txt')).toBe(false);
    expect(() => r.write('../escape', 'x')).toThrow();
  });
});
