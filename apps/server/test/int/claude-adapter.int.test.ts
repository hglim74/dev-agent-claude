import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ClaudeCliAdapter, type AiRunRequest } from '../../src/adapters/ai/index.js';
import { FakeClock } from '../../src/adapters/host/clock.js';
import { SystemProcessTable } from '../../src/adapters/host/process-table.js';
import { SystemSpawner } from '../../src/adapters/process/spawn.js';
import { getTestRoot } from '../harness/test-root.js';

// Step 16: 가짜 `claude`(실행 파일)를 실제 프로세스로 띄워 spawn·로그 저장·타임아웃(FakeClock)을 확인한다.

const SID = '11111111-2222-4333-8444-555555555555';
const fixtures = path.resolve(import.meta.dirname, '../fixtures');
let n = 0;

function scene(calls: unknown[]): { dir: string; env: Record<string, string>; req: AiRunRequest } {
  const dir = path.join(getTestRoot().root, `claude-int-${++n}`);
  mkdirSync(dir, { recursive: true });
  const scenario = path.join(dir, 'scenario.json');
  writeFileSync(scenario, JSON.stringify({ calls }));
  const env = {
    PATH: process.env.PATH ?? '',
    HOME: dir,
    CLAUDE_FAKE_SCENARIO: scenario,
    CLAUDE_FAKE_LOG: path.join(dir, 'calls.jsonl'),
  };
  const req: AiRunRequest = {
    runId: 'r1',
    logDir: path.join(dir, 'logs', 'runs', 'r1'),
    cwd: dir,
    prompt: '작업 유형: implement\n파일을 만든다.\n',
    sessionId: SID,
    resume: false,
    permissionStrategy: 'bypass',
    maxTurns: 20,
  };
  return { dir, env, req };
}

function adapter(env: Record<string, string>, clock = new FakeClock()): ClaudeCliAdapter {
  return new ClaudeCliAdapter({
    spawner: new SystemSpawner(new SystemProcessTable()),
    clock,
    baseEnv: env,
    isRoot: false,
  });
}

describe('ClaudeCliAdapter + 가짜 claude [FR-ENG-1~15]', () => {
  it('프롬프트를 stdin으로 보내고 stream-json을 파싱·저장하며 PID를 알린다', async () => {
    const { dir, env, req } = scene([
      {
        match: { jobKind: 'implement' },
        writeFiles: { 'out.txt': 'hi' },
        result: path.join(fixtures, 'stream.jsonl'),
      },
    ]);
    let pid = 0;
    const r = await adapter(env).run({ ...req, onSpawned: (p) => void (pid = p.pid) });
    expect(r).toMatchObject({ outcome: 'exited', exitCode: 0 });
    expect(r.pid).toBe(pid);
    expect(r.pgid).toBe(pid);
    expect(r.startTicks).toBeGreaterThan(0);
    expect(r.summary).toMatchObject({ sawResult: true, turns: 1, costUsd: 0.01, isError: false });
    expect(readFileSync(path.join(dir, 'out.txt'), 'utf8')).toBe('hi');
    const f = (name: string) => readFileSync(path.join(req.logDir, name), 'utf8');
    expect(f('prompt.md')).toContain('작업 유형: implement');
    expect(f('stream.jsonl')).toContain('"type":"result"');
    expect(JSON.parse(f('args.json'))).toEqual(expect.arrayContaining(['-p', '--session-id', SID]));
    const call = JSON.parse(
      readFileSync(path.join(dir, 'calls.jsonl'), 'utf8').trim().split('\n')[0]!,
    );
    expect(call.stdin).toContain('파일을 만든다');
    expect(call.args).toContain('--dangerously-skip-permissions');
  });

  it('한도 메시지 응답은 오류 결과로 파싱된다', async () => {
    const { env, req } = scene([
      { result: path.join(fixtures, 'limit-3pm.jsonl'), exitCode: 1, stderr: 'limit\n' },
    ]);
    const r = await adapter(env).run(req);
    expect(r.exitCode).toBe(1);
    expect(r.summary.isError).toBe(true);
    expect(r.summary.resultText).toContain('usage limit');
    expect(r.stderrTail).toContain('limit');
  });

  it('무응답 30분(FakeClock)이면 SIGTERM으로 종료하고 응답 없음으로 판정한다', async () => {
    const { env, req } = scene([{ noResponse: true }]);
    const clock = new FakeClock();
    let spawned!: () => void;
    const ready = new Promise<void>((r) => (spawned = r));
    const p = adapter(env, clock).run({ ...req, onSpawned: () => spawned() });
    await ready;
    clock.advance(30 * 60_000);
    const r = await p;
    expect(r.outcome).toBe('timed_out_no_output');
    expect(r.signal).toBe('SIGTERM');
  });

  it('--max-turns를 거부하는 CLI는 옵션 없이 다시 실행한다', async () => {
    const { env, req } = scene([{ result: path.join(fixtures, 'stream.jsonl') }]);
    const r = await adapter({ ...env, CLAUDE_FAKE_REJECT_MAX_TURNS: '1' }).run(req);
    expect(r.maxTurnsRejected).toBe(true);
    expect(r.exitCode).toBe(0);
  });

  it('없는 실행 파일은 오류로 거부된다', async () => {
    const { env, req } = scene([]);
    const a = new ClaudeCliAdapter({
      spawner: new SystemSpawner(new SystemProcessTable()),
      clock: new FakeClock(),
      baseEnv: env,
      isRoot: false,
      command: '/nonexistent/claude',
    });
    await expect(a.run(req)).rejects.toThrow();
  });
});
