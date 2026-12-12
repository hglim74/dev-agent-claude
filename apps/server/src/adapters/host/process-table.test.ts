import { spawn } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { FakeProcessTable, SystemProcessTable, parseStartTicks } from './process-table.js';

describe('parseStartTicks', () => {
  it('comm에 공백·괄호가 있어도 22번째 필드를 읽는다', () => {
    const rest = Array.from({ length: 50 }, (_, i) => String(i + 3)); // 3번째 필드부터
    const stat = `123 (my (weird) cmd) ${rest.join(' ')}`;
    expect(parseStartTicks(stat)).toBe(22);
    expect(parseStartTicks('no paren')).toBeNull();
    expect(parseStartTicks('1 (x) S 1')).toBeNull();
    expect(parseStartTicks('1 (x) ' + Array(25).fill('-1').join(' '))).toBeNull();
  });
});

describe('SystemProcessTable', () => {
  const t = new SystemProcessTable();

  it('자기 자신의 시작 시각을 읽고, 없는 PID는 null', async () => {
    expect(await t.startTicks(process.pid)).toBeGreaterThan(0);
    expect(await t.startTicks(2 ** 22 + 12345)).toBeNull();
  });

  it('잘못된 그룹 번호는 건드리지 않는다', () => {
    expect(t.killGroup(0, 'SIGTERM')).toBe(false);
    expect(t.killGroup(1, 'SIGKILL')).toBe(false);
    expect(t.groupAlive(-5)).toBe(false);
    expect(t.groupAlive(2 ** 22 + 99999)).toBe(false);
    expect(t.killGroup(2 ** 22 + 99999, 'SIGTERM')).toBe(false);
  });

  it('새 프로세스 그룹을 만들어 종료할 수 있다', async () => {
    const child = spawn('sleep', ['30'], { detached: true, stdio: 'ignore' });
    const pid = child.pid!;
    expect(t.groupAlive(pid)).toBe(true);
    expect(t.killGroup(pid, 'SIGTERM')).toBe(true);
    await new Promise((r) => child.once('exit', r));
    expect(t.groupAlive(pid)).toBe(false);
  });
});

describe('FakeProcessTable', () => {
  it('SIGTERM을 무시하는 그룹은 SIGKILL로만 사라진다', async () => {
    const f = new FakeProcessTable();
    f.add(10, 10, 111);
    f.add(11, 10, 112);
    f.ignoreTerm.add(10);
    expect(await f.startTicks(10)).toBe(111);
    expect(await f.startTicks(99)).toBeNull();
    expect(f.killGroup(10, 'SIGTERM')).toBe(true);
    expect(f.groupAlive(10)).toBe(true);
    expect(f.killGroup(10, 'SIGKILL')).toBe(true);
    expect(f.groupAlive(10)).toBe(false);
    expect(f.killGroup(10, 'SIGTERM')).toBe(false);
    expect(f.signals).toHaveLength(3);
  });
});
