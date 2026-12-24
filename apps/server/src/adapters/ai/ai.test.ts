import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { getTestRoot } from '../../../test/harness/test-root.js';
import { Masker } from '../../config/secrets/mask.js';
import { FakeClock } from '../host/clock.js';
import { FakeSpawner } from '../process/spawn.js';
import { buildClaudeArgs, buildClaudeEnv } from './build-claude-args.js';
import { ClaudeCliAdapter, InMemoryAiAdapter, type AiRunRequest } from './claude-adapter.js';
import { StreamJsonParser } from './stream-parser.js';

const SID = '11111111-2222-4333-8444-555555555555';
const base = {
  sessionId: SID,
  resume: false,
  permissionStrategy: 'bypass' as const,
  isRoot: false,
};

describe('buildClaudeArgs', () => {
  it('기본 인자: 새 세션, bypass, --continue 없음', () => {
    const { args } = buildClaudeArgs({ ...base, maxTurns: 30, jsonSchema: { type: 'object' } });
    expect(args).toEqual([
      '-p',
      '--output-format',
      'stream-json',
      '--verbose',
      '--setting-sources',
      'user',
      '--strict-mcp-config',
      '--session-id',
      SID,
      '--json-schema',
      '{"type":"object"}',
      '--max-turns',
      '30',
      '--dangerously-skip-permissions',
    ]);
    expect(args).not.toContain('--continue');
    expect(args).not.toContain('--append-system-prompt');
  });

  it('이어하기는 --resume', () => {
    const { args } = buildClaudeArgs({ ...base, resume: true });
    expect(args).toContain('--resume');
    expect(args).not.toContain('--session-id');
  });

  it('권한 전략 4종', () => {
    const f = (s: 'auto' | 'acceptEdits') =>
      buildClaudeArgs({ ...base, permissionStrategy: s }).args.join(' ');
    expect(f('auto')).toContain('--permission-mode auto --permission-prompts none');
    expect(f('acceptEdits')).toContain('--permission-mode acceptEdits --permission-prompts none');
    const allowed = buildClaudeArgs({
      ...base,
      permissionStrategy: 'allowed',
      allowedTools: ['Read', 'Bash(git:*)'],
    }).args.join(' ');
    expect(allowed).toContain('--allowedTools Read,Bash(git:*) --permission-prompts none');
    expect(() => buildClaudeArgs({ ...base, permissionStrategy: 'allowed' })).toThrow();
  });

  it('root면 bypass를 auto로 바꾸고 알린다', () => {
    const r = buildClaudeArgs({ ...base, isRoot: true });
    expect(r.downgradedFromBypass).toBe(true);
    expect(r.effectivePermissionStrategy).toBe('auto');
    expect(r.args).not.toContain('--dangerously-skip-permissions');
    // root가 아닌 auto는 전환이 아니다
    expect(
      buildClaudeArgs({ ...base, permissionStrategy: 'auto', isRoot: true }).downgradedFromBypass,
    ).toBe(false);
  });

  it('모델·예산·읽기 전용·첨부 폴더', () => {
    const { args } = buildClaudeArgs({
      ...base,
      model: 'm1',
      fallbackModel: 'm2',
      maxBudgetUsd: 2.5,
      readOnly: true,
      addDirs: ['/a/inputs'],
    });
    expect(args.join(' ')).toContain('--model m1 --fallback-model m2 --max-budget-usd 2.5');
    expect(args.join(' ')).toContain('--disallowedTools Edit,Write,NotebookEdit');
    expect(args.join(' ')).toContain('--add-dir /a/inputs');
  });

  it('잘못된 입력 거부', () => {
    expect(() => buildClaudeArgs({ ...base, sessionId: 'x' })).toThrow();
    expect(() => buildClaudeArgs({ ...base, maxTurns: 0 })).toThrow();
  });
});

describe('buildClaudeEnv', () => {
  it('허용 목록만 전달하고 비밀값은 걸러낸다', () => {
    const env = buildClaudeEnv({
      base: {
        PATH: '/bin',
        HOME: '/h',
        USER: 'u',
        LANG: 'C',
        ANTHROPIC_MODEL: 'x',
        CLAUDE_FOO: '1',
        SESSION_SECRET: 'secret',
        GITHUB_TOKEN: 't',
        VAPID_PRIVATE_KEY: 'k',
      },
      claudeEnv: { CLAUDE_CODE_OAUTH_TOKEN: 'tok' },
      portSlot: 3,
    });
    expect(Object.keys(env).sort()).toEqual(
      [
        'ANTHROPIC_MODEL',
        'CLAUDE_CODE_OAUTH_TOKEN',
        'CLAUDE_FOO',
        'DEVSERVER_PORT_BASE',
        'DEVSERVER_PORT_COUNT',
        'GRADLE_OPTS',
        'HOME',
        'LANG',
        'PATH',
        'PORT',
        'USER',
      ].sort(),
    );
    expect(env.DEVSERVER_PORT_BASE).toBe('20300');
    expect(env.PORT).toBe('20300');
    expect(env.DEVSERVER_PORT_COUNT).toBe('100');
  });

  it('포트 슬롯이 없으면 포트 변수를 만들지 않는다', () => {
    expect(buildClaudeEnv({ base: {}, portSlot: null }).PORT).toBeUndefined();
  });
});

describe('StreamJsonParser', () => {
  it('청크 경계·비JSON 줄·도구·결과를 처리한다', () => {
    const p = new StreamJsonParser();
    const lines = [
      '{"type":"system","subtype":"init","session_id":"s1","model":"m"}',
      'not json',
      '{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Edit"}]}}',
      '{"type":"result","subtype":"success","is_error":false,"result":"끝","num_turns":4,"total_cost_usd":0.5,"structured_output":{"a":1}}',
    ].join('\n');
    p.write(lines.slice(0, 50));
    p.write(lines.slice(50));
    const s = p.end();
    expect(s).toMatchObject({
      sessionId: 's1',
      model: 'm',
      lastTool: 'Edit',
      turns: 4,
      costUsd: 0.5,
      sawResult: true,
      isError: false,
      resultText: '끝',
      nonJsonLines: 1,
      structuredOutput: { a: 1 },
    });
  });

  it('structured_output이 있으면 result 본문과 별개로 그대로 담는다', () => {
    const p = new StreamJsonParser();
    p.write(
      JSON.stringify({
        type: 'result',
        subtype: 'success',
        is_error: false,
        result: '본문\n```json\n{"b":2}\n```',
        structured_output: { a: 1 },
      }) + '\n',
    );
    expect(p.end()).toMatchObject({
      structuredOutput: { a: 1 },
      resultText: '본문\n```json\n{"b":2}\n```',
    });
  });

  it('structured_output이 없으면 null이고 result 본문의 json 블록은 본문에 그대로 남는다', () => {
    const p = new StreamJsonParser();
    p.write(
      JSON.stringify({
        type: 'result',
        subtype: 'success',
        is_error: false,
        result: '본문\n```json\n{"b":2}\n```',
      }) + '\n',
    );
    expect(p.end()).toMatchObject({
      structuredOutput: null,
      resultText: '본문\n```json\n{"b":2}\n```',
    });
  });

  it('result가 없으면 assistant 수가 턴 수', () => {
    const p = new StreamJsonParser();
    p.write(
      '{"type":"assistant","message":{"content":[]}}\n{"type":"assistant","message":{"content":[]}}\n',
    );
    expect(p.end()).toMatchObject({ turns: 2, sawResult: false, sawResponseEvent: true });
  });
});

let seq = 0;
function tmp(): string {
  return path.join(getTestRoot().root, `ai-unit-${++seq}`);
}

function makeReq(over: Partial<AiRunRequest> = {}): AiRunRequest {
  return {
    runId: 'r1',
    logDir: path.join(tmp(), 'runs', 'r1'),
    cwd: '/tmp',
    prompt: '작업 유형: implement\n본문',
    sessionId: SID,
    resume: false,
    permissionStrategy: 'bypass',
    maxTurns: 10,
    ...over,
  };
}

describe('ClaudeCliAdapter (FakeSpawner)', () => {
  it('로그를 저장하고 spawn 전후 훅을 부르며 비밀값은 가린다', async () => {
    const clock = new FakeClock();
    const spawner = new FakeSpawner([
      {
        stdout: [
          '{"type":"result","is_error":false,"result":"token=SECRETVALUE123","num_turns":1}\n',
        ],
        stderr: ['warn SECRETVALUE123\n'],
      },
    ]);
    const a = new ClaudeCliAdapter({
      spawner,
      clock,
      masker: new Masker(['SECRETVALUE123']),
      baseEnv: { PATH: '/bin', SESSION_SECRET: 'x' },
      isRoot: false,
    });
    const order: string[] = [];
    const req = makeReq({
      onBeforeSpawn: () => void order.push('before'),
      onSpawned: (p) => void order.push(`spawned:${p.pid}:${p.pgid}`),
    });
    const r = await a.run(req);
    expect(order).toEqual(['before', 'spawned:40001:40001']);
    expect(r).toMatchObject({ outcome: 'exited', exitCode: 0, pid: 40001, startTicks: 1001 });
    expect(r.summary.resultText).toContain('SECRETVALUE123'); // 파서는 원문
    expect(spawner.requests[0]?.stdin).toContain('본문');
    expect(spawner.requests[0]?.env.SESSION_SECRET).toBeUndefined();
    const f = (n: string) => readFileSync(path.join(req.logDir, n), 'utf8');
    expect(f('prompt.md')).toContain('본문');
    expect(JSON.parse(f('args.json'))).toContain('--session-id');
    expect(f('stream.jsonl')).not.toContain('SECRETVALUE123');
    expect(f('stderr.log')).not.toContain('SECRETVALUE123');
    expect(f('result.json')).not.toContain('SECRETVALUE123');
  });

  it('무출력 30분이면 SIGTERM, 20초 뒤 SIGKILL', async () => {
    const clock = new FakeClock();
    const spawner = new FakeSpawner([{ hang: true, ignoreTerm: true }]);
    const a = new ClaudeCliAdapter({ spawner, clock, baseEnv: {}, isRoot: false });
    let spawned!: () => void;
    const ready = new Promise<void>((r) => (spawned = r));
    const p = a.run(makeReq({ onSpawned: () => spawned() }));
    await ready;
    clock.advance(30 * 60_000 - 1);
    expect(spawner.signals).toEqual([]);
    clock.advance(1);
    expect(spawner.signals).toEqual(['SIGTERM']);
    clock.advance(20_000);
    expect(spawner.signals).toEqual(['SIGTERM', 'SIGKILL']);
    expect((await p).outcome).toBe('timed_out_no_output');
    expect(clock.pendingTimers).toBe(0);
  });

  it('출력이 계속 오면 무출력 타이머가 갱신되고, 120분이면 실행 시간 초과', async () => {
    const clock = new FakeClock();
    const spawner = new FakeSpawner([{ hang: true }]);
    const a = new ClaudeCliAdapter({ spawner, clock, baseEnv: {}, isRoot: false });
    let spawned!: () => void;
    const ready = new Promise<void>((r) => (spawned = r));
    const p = a.run(makeReq({ onSpawned: () => spawned() }));
    await ready;
    const out = spawner.requests[0]!.onStdout;
    for (let i = 0; i < 5; i++) {
      clock.advance(25 * 60_000);
      out('{"type":"assistant","message":{"content":[]}}\n');
      if (i < 4) expect(spawner.signals).toEqual([]);
    }
    // 25분 간격 출력이 계속돼도 120분(5번째 advance 직전)에 상한이 걸린다.
    expect(spawner.signals[0]).toBe('SIGTERM');
    expect((await p).outcome).toBe('timed_out_run');
  });

  it('호출자 중단(signal)은 aborted', async () => {
    const clock = new FakeClock();
    const spawner = new FakeSpawner([{ hang: true }]);
    const a = new ClaudeCliAdapter({ spawner, clock, baseEnv: {}, isRoot: false });
    const ac = new AbortController();
    let spawned!: () => void;
    const ready = new Promise<void>((r) => (spawned = r));
    const p = a.run(makeReq({ signal: ac.signal, onSpawned: () => spawned() }));
    await ready;
    ac.abort();
    const r = await p;
    expect(r.outcome).toBe('aborted');
    expect(spawner.signals).toEqual(['SIGTERM']);
  });

  it('--max-turns 거부 시 옵션 없이 즉시 다시 실행하고 알린다', async () => {
    const spawner = new FakeSpawner([
      { stderr: ["error: unknown option '--max-turns'\n"], exit: { code: 1, signal: null } },
      { stdout: ['{"type":"result","is_error":false,"result":"ok","num_turns":1}\n'] },
    ]);
    const a = new ClaudeCliAdapter({ spawner, clock: new FakeClock(), baseEnv: {}, isRoot: false });
    const r = await a.run(makeReq());
    expect(r.maxTurnsRejected).toBe(true);
    expect(r.exitCode).toBe(0);
    expect(spawner.requests[0]!.args).toContain('--max-turns');
    expect(spawner.requests[1]!.args).not.toContain('--max-turns');
  });

  it('이미 거부된 CLI면 처음부터 생략', async () => {
    const spawner = new FakeSpawner([{}]);
    const a = new ClaudeCliAdapter({ spawner, clock: new FakeClock(), baseEnv: {}, isRoot: false });
    const r = await a.run(makeReq({ maxTurnsUnsupported: true }));
    expect(r.maxTurnsRejected).toBe(false);
    expect(spawner.requests[0]!.args).not.toContain('--max-turns');
  });

  it('10분마다 진행 정보를 알린다', async () => {
    const clock = new FakeClock();
    const spawner = new FakeSpawner([{ hang: true }]);
    const a = new ClaudeCliAdapter({ spawner, clock, baseEnv: {}, isRoot: false });
    const seen: number[] = [];
    let spawned!: () => void;
    const ready = new Promise<void>((r) => (spawned = r));
    const ac = new AbortController();
    const p = a.run(
      makeReq({
        signal: ac.signal,
        onSpawned: () => spawned(),
        onProgress: (i) => void seen.push(i.elapsedMs),
      }),
    );
    await ready;
    spawner.requests[0]!.onStdout('{"type":"assistant","message":{"content":[]}}\n');
    clock.advance(10 * 60_000);
    clock.advance(10 * 60_000);
    expect(seen).toEqual([600_000, 1_200_000]);
    ac.abort();
    await p;
  });

  it('spawn 전에 이미 중단됐으면 띄우지 않는다', async () => {
    const spawner = new FakeSpawner();
    const a = new ClaudeCliAdapter({ spawner, clock: new FakeClock(), baseEnv: {}, isRoot: false });
    const ac = new AbortController();
    ac.abort();
    const r = await a.run(makeReq({ signal: ac.signal }));
    expect(r.outcome).toBe('aborted');
    expect(spawner.requests).toHaveLength(0);
  });
});

describe('InMemoryAiAdapter', () => {
  it('요청을 기록하고 정해 둔 결과를 돌려준다', async () => {
    const m = new InMemoryAiAdapter([{ exitCode: 3 }]);
    const r = await m.run(makeReq());
    expect(r.exitCode).toBe(3);
    expect(m.requests).toHaveLength(1);
    expect(existsSync(m.requests[0]!.logDir)).toBe(false);
  });
});
