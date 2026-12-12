import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { getTestRoot } from '../../../test/harness/test-root.js';
import { FlockHolder, FlockProbe } from './flock.js';
import { FakeSpawner } from './spawn.js';

describe('flock 어댑터 (08 3.5절)', () => {
  it('FlockProbe: 없는 파일은 만들지 않고, 잡힌 파일은 busy, 풀리면 free (실제 flock)', async () => {
    const d = path.join(getTestRoot().root, 'flock-real');
    mkdirSync(d, { recursive: true });
    const f = path.join(d, 'x.lock');
    const probe = new FlockProbe();
    expect(probe.probe(f)).toBe('absent');
    expect(existsSync(f)).toBe(false);
    writeFileSync(f, '');
    expect(probe.probe(f)).toBe('free');
    const holder = spawn('flock', ['-n', f, 'sleep', '30'], { stdio: 'ignore', detached: true });
    await new Promise((r) => setTimeout(r, 300));
    try {
      expect(probe.probe(f)).toBe('busy');
    } finally {
      process.kill(-holder.pid!, 'SIGKILL');
    }
    await new Promise((r) => holder.once('close', r));
    expect(probe.probe(f)).toBe('free');
  });

  it('FlockHolder: 잡으면 핸들, 이미 종료(코드 1)하면 null', async () => {
    const spawner = new FakeSpawner([{ hang: true }, { exit: { code: 1, signal: null } }]);
    const h = new FlockHolder(spawner, {}, 20);
    const held = await h.hold('/work/x/.claude-plan-logs/run_plan.lock');
    expect(held).not.toBeNull();
    expect(spawner.requests[0]).toMatchObject({
      command: 'flock',
      args: ['-n', '/work/x/.claude-plan-logs/run_plan.lock', 'sleep', 'infinity'],
    });
    held!.release();
    expect(spawner.signals).toEqual(['SIGTERM']);
    expect(await h.hold('/work/x/.claude-plan-logs/run_plan.lock')).toBeNull();
  });
});
