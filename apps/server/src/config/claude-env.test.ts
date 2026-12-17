import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { getTestRoot } from '../../test/harness/test-root.js';
import { ClaudeCliAdapter } from '../adapters/ai/claude-adapter.js';
import { FakeClock } from '../adapters/host/clock.js';
import { FakeSpawner } from '../adapters/process/spawn.js';
import { ClaudeEnvError, loadClaudeEnv, parseClaudeEnvText } from './claude-env.js';
import { Masker } from './secrets/mask.js';

const TOKEN = 'sk-ant-oat01-SECRETTOKEN-1234567890';
let seq = 0;
function cfgDir(): string {
  const d = path.join(getTestRoot().root, `claude-env-${++seq}`);
  mkdirSync(d, { recursive: true });
  return d;
}
function writeEnv(dir: string, text: string, mode = 0o600): string {
  const f = path.join(dir, 'claude.env');
  writeFileSync(f, text);
  chmodSync(f, mode);
  return f;
}

describe('loadClaudeEnv', () => {
  it('파일이 없으면 빈 객체', () => {
    expect(loadClaudeEnv(cfgDir())).toEqual({});
  });

  it('정상 파일: 주석·빈 줄을 건너뛰고 값을 마스커에 등록한다', () => {
    const d = cfgDir();
    writeEnv(d, `# 인증\n\nCLAUDE_CODE_OAUTH_TOKEN=${TOKEN}\n`);
    const masker = new Masker();
    expect(loadClaudeEnv(d, { masker })).toEqual({ CLAUDE_CODE_OAUTH_TOKEN: TOKEN });
    expect(masker.mask(`x ${TOKEN} y`)).not.toContain(TOKEN);
  });

  it('권한 644는 거부하고 오류에 값을 넣지 않는다', () => {
    const d = cfgDir();
    writeEnv(d, `CLAUDE_CODE_OAUTH_TOKEN=${TOKEN}\n`, 0o644);
    let err: unknown;
    try {
      loadClaudeEnv(d);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ClaudeEnvError);
    expect((err as Error).message).toContain('644');
    expect((err as Error).message).not.toContain(TOKEN);
  });

  it('형식 오류는 줄 번호만 알리고 값을 넣지 않는다', () => {
    expect(() => parseClaudeEnvText(`OK=1\n${TOKEN}\n`)).toThrow(/2번째 줄/);
    try {
      parseClaudeEnvText(`${TOKEN}\n`);
    } catch (e) {
      expect((e as Error).message).not.toContain(TOKEN);
    }
  });
});

describe('ClaudeCliAdapter defaultClaudeEnv', () => {
  const req = (over: object = {}) => ({
    runId: 'r1',
    logDir: path.join(cfgDir(), 'runs', 'r1'),
    cwd: '/tmp',
    prompt: 'p',
    sessionId: '11111111-2222-4333-8444-555555555555',
    resume: false,
    permissionStrategy: 'bypass' as const,
    ...over,
  });

  it('기본 인증 환경을 쓰고 요청의 claudeEnv가 우선한다', async () => {
    const spawner = new FakeSpawner([{}, {}]);
    const a = new ClaudeCliAdapter({
      spawner,
      clock: new FakeClock(),
      baseEnv: { PATH: '/bin' },
      isRoot: false,
      defaultClaudeEnv: { CLAUDE_CODE_OAUTH_TOKEN: 'from-file', EXTRA: 'e' },
    });
    await a.run(req());
    expect(spawner.requests[0]?.env.CLAUDE_CODE_OAUTH_TOKEN).toBe('from-file');
    await a.run(req({ claudeEnv: { CLAUDE_CODE_OAUTH_TOKEN: 'from-req' } }));
    expect(spawner.requests[1]?.env.CLAUDE_CODE_OAUTH_TOKEN).toBe('from-req');
    expect(spawner.requests[1]?.env.EXTRA).toBe('e');
  });

  it('로그 파일에 토큰이 남지 않는다', async () => {
    const d = cfgDir();
    writeEnv(d, `CLAUDE_CODE_OAUTH_TOKEN=${TOKEN}\n`);
    const masker = new Masker();
    const env = loadClaudeEnv(d, { masker });
    const spawner = new FakeSpawner([
      {
        stdout: [`{"type":"result","is_error":false,"result":"t=${TOKEN}","num_turns":1}\n`],
        stderr: [`auth ${TOKEN}\n`],
      },
    ]);
    const a = new ClaudeCliAdapter({
      spawner,
      clock: new FakeClock(),
      masker,
      baseEnv: { PATH: '/bin' },
      isRoot: false,
      defaultClaudeEnv: env,
    });
    const r = req();
    await a.run(r);
    for (const n of ['stream.jsonl', 'stderr.log', 'result.json', 'args.json']) {
      expect(readFileSync(path.join(r.logDir, n), 'utf8')).not.toContain(TOKEN);
    }
  });
});
