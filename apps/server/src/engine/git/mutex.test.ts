import { describe, expect, it } from 'vitest';
import { ProjectGitMutex } from './mutex.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('프로젝트별 Git 뮤텍스 (09 5.0절)', () => {
  it('같은 프로젝트는 FIFO로 한 번에 1개, 다른 프로젝트는 병렬', async () => {
    const m = new ProjectGitMutex();
    const log: string[] = [];
    const job = (p: string, n: string, ms: number) =>
      m.run(p, async () => {
        log.push(`${n}+`);
        await sleep(ms);
        log.push(`${n}-`);
      });
    await Promise.all([job('A', 'a1', 20), job('A', 'a2', 1), job('B', 'b1', 1)]);
    expect(log.indexOf('a1-')).toBeLessThan(log.indexOf('a2+'));
    expect(log.indexOf('b1+')).toBeLessThan(log.indexOf('a1-'));
    expect(m.isBusy('A')).toBe(false);
  });

  it('앞 작업이 던져도 다음 작업은 진행한다', async () => {
    const m = new ProjectGitMutex();
    const bad = m.run('A', async () => {
      throw new Error('x');
    });
    const ok = m.run('A', async () => 7);
    await expect(bad).rejects.toThrow('x');
    await expect(ok).resolves.toBe(7);
  });
});
