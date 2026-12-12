import { describe, expect, it } from 'vitest';
import { setSetting } from '../db/repos/index.js';
import { makeKit } from '../../test/harness/queue-kit.js';
import { BuildSlots, isMergeKind, pickPortSlot, readConcurrencyLimits } from './limits.js';

describe('동시 실행 제한 (08 3.2절)', () => {
  it('설정이 없거나 범위를 벗어나면 기본값(2, 1)을 쓴다', async () => {
    const k = await makeKit();
    expect(readConcurrencyLimits(k.repo)).toEqual({ maxConcurrentRuns: 2, maxConcurrentBuilds: 1 });
    setSetting(k.repo, { scope: 'global' }, 'maxConcurrentRuns', 5, null);
    setSetting(k.repo, { scope: 'global' }, 'maxConcurrentBuilds', 3, null);
    expect(readConcurrencyLimits(k.repo)).toEqual({ maxConcurrentRuns: 5, maxConcurrentBuilds: 3 });
    k.h.sqlite.prepare("UPDATE settings SET value_json='99' WHERE key='maxConcurrentRuns'").run();
    k.h.sqlite
      .prepare("UPDATE settings SET value_json='\"x\"' WHERE key='maxConcurrentBuilds'")
      .run();
    expect(readConcurrencyLimits(k.repo)).toEqual({ maxConcurrentRuns: 2, maxConcurrentBuilds: 1 });
  });

  it('포트 번호는 비어 있는 가장 작은 수, 16개가 차면 null', () => {
    expect(pickPortSlot([])).toBe(0);
    expect(pickPortSlot([0, null, 2])).toBe(1);
    expect(pickPortSlot(Array.from({ length: 16 }, (_, i) => i))).toBeNull();
  });

  it('머지 종류 판별', () => {
    expect(isMergeKind('merge')).toBe(true);
    expect(isMergeKind('merge_sub')).toBe(true);
    expect(isMergeKind('implement')).toBe(false);
  });
});

describe('BuildSlots', () => {
  it('tryAcquire는 상한까지만 잡고 같은 소유자는 중복으로 세지 않는다', () => {
    const s = new BuildSlots(() => 1);
    expect(s.available).toBe(true);
    expect(s.tryAcquire('a')).toBe(true);
    expect(s.tryAcquire('a')).toBe(true);
    expect(s.tryAcquire('b')).toBe(false);
    expect(s.used).toBe(1);
    expect(s.has('a')).toBe(true);
    expect(s.available).toBe(false);
    s.release('a');
    s.release('a');
    expect(s.used).toBe(0);
  });

  it('acquire는 슬롯이 날 때까지 기다리고 먼저 온 순서로 받는다', async () => {
    const s = new BuildSlots(() => 1);
    const order: string[] = [];
    const releaseA = await s.acquire('a');
    const pb = s.acquire('b').then((r) => {
      order.push('b');
      return r;
    });
    const pc = s.acquire('c').then((r) => {
      order.push('c');
      return r;
    });
    expect(s.waiting).toBe(2);
    expect(s.available).toBe(false);
    expect(s.tryAcquire('d')).toBe(false);
    releaseA();
    const releaseB = await pb;
    expect(order).toEqual(['b']);
    releaseB();
    await pc;
    expect(order).toEqual(['b', 'c']);
  });

  it('상한이 늘면 grant로 대기자를 깨운다', async () => {
    let cap = 1;
    const s = new BuildSlots(() => cap);
    await s.acquire('a');
    const pb = s.acquire('b');
    cap = 2;
    s.grant();
    await pb;
    expect(s.used).toBe(2);
    s.grant();
  });
});
