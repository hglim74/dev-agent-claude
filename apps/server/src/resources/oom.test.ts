import { describe, expect, it } from 'vitest';
import { memoryEventsPath, OomWatcher, parseOomKill } from './oom.js';

const EVENTS = (n: number): string =>
  `low 0\nhigh 0\nmax 0\noom 1\noom_kill ${n}\noom_group_kill 0\n`;

describe('memory.events 대조 (ERR-RES-3)', () => {
  it('oom_kill 값을 읽는다(oom_group_kill과 구분)', () => {
    expect(parseOomKill(EVENTS(3))).toBe(3);
    expect(parseOomKill('low 0\n')).toBeNull();
  });
  it('cgroup v2 경로를 만든다', () => {
    expect(memoryEventsPath('0::/system.slice/devserver.service\n')).toBe(
      '/sys/fs/cgroup/system.slice/devserver.service/memory.events',
    );
    expect(memoryEventsPath('0::/\n')).toBe('/sys/fs/cgroup/memory.events');
    expect(memoryEventsPath('12:memory:/x\n')).toBeNull();
  });
  it('기동 때보다 늘었을 때만 true, 읽기 실패·기준 없음은 false', async () => {
    let n = 1;
    let fail = false;
    const w = new OomWatcher({
      read: () => (fail ? Promise.reject(new Error('EACCES')) : Promise.resolve(EVENTS(n))),
    });
    await w.mark();
    expect(await w.killedSinceMark()).toBe(false);
    n = 2;
    expect(await w.killedSinceMark()).toBe(true);
    fail = true;
    expect(await w.killedSinceMark()).toBe(false);
    const none = new OomWatcher({ read: () => Promise.reject(new Error('x')) });
    await none.mark();
    expect(await none.killedSinceMark()).toBe(false);
  });
});
