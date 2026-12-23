import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { FakeClock } from '../../src/adapters/host/clock.js';
import { SequentialIdGen } from '../../src/adapters/host/id-gen.js';
import { FakeNotifier } from '../../src/adapters/host/sd-notify.js';
import { FakeProcessTable } from '../../src/adapters/host/process-table.js';
import type { AiAdapter } from '../../src/adapters/ai/claude-adapter.js';
import type { ServerEnv } from '../../src/config/index.js';
import { getServerState, setServerState } from '../../src/db/repos/index.js';
import { startServer, type RunningServer, type StartOptions } from '../../src/main.js';
import { buildProductionStartOptions } from '../../src/production-options.js';
import { getTestRoot } from '../harness/test-root.js';

// 운영 main의 옵션 조립(AI 어댑터 주입)과 기동 시 실행기 등록 로그.

let n = 0;
function makeEnv(): ServerEnv {
  const root = path.join(getTestRoot().root, `prod-boot-${++n}`);
  return {
    PORT: 8730,
    DATA_ROOT: path.join(root, 'data'),
    PUBLIC_ORIGIN: 'https://dev.example.test',
    CLIENT_IP_HEADER: 'x-forwarded-for',
    LOG_LEVEL: 'info',
    SESSION_SECRET: Buffer.alloc(32, 7).toString('base64'),
    VAPID_PUBLIC_KEY: 'pub',
    VAPID_PRIVATE_KEY: 'priv',
    VAPID_SUBJECT: 'mailto:a@b.test',
    SYSTEM_REPO_PATH: path.join(root, 'sys'),
  };
}

function boot(env: ServerEnv, extra: Partial<StartOptions>): Promise<RunningServer> {
  return startServer({
    env,
    port: 0,
    clock: new FakeClock(),
    ids: new SequentialIdGen(),
    notifier: new FakeNotifier(),
    dbFile: path.join(env.DATA_ROOT, '..', 'prod.sqlite'),
    watchdogMs: null,
    masterKey: Buffer.alloc(32, 9),
    processTable: new FakeProcessTable(),
    resourceProbe: {
      read: () =>
        Promise.resolve({
          memoryGiB: 8,
          load: 0.1,
          loadAvg1: 1.2,
          cpuCount: 12,
          diskFreeGb: 100,
          failed: [],
        }),
    },
    graceMs: 1000,
    sandboxGate: false,
    ...extra,
  });
}

function serverLogLines(env: ServerEnv): Record<string, unknown>[] {
  const dir = path.join(env.DATA_ROOT, 'logs', 'server');
  return fs
    .readdirSync(dir)
    .filter((f) => f.startsWith('server'))
    .flatMap((f) => fs.readFileSync(path.join(dir, f), 'utf8').split('\n'))
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

describe('buildProductionStartOptions', () => {
  it('claude.env가 없으면 ai를 포함한다', () => {
    const env = makeEnv();
    const configDir = path.join(getTestRoot().root, `prod-cfg-ok-${n}`);
    fs.mkdirSync(configDir, { recursive: true });
    const o = buildProductionStartOptions(env, { configDir, homeDir: configDir });
    expect(o.ai).toBeDefined();
    expect(o.aiConfigError).toBeUndefined();
  });

  it('claude.env 권한 오류면 ai 없이 사유만 돌려준다(값 노출 없음)', () => {
    const env = makeEnv();
    const configDir = path.join(getTestRoot().root, `prod-cfg-bad-${n}`);
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(path.join(configDir, 'claude.env'), 'CLAUDE_CODE_OAUTH_TOKEN=sekret-value\n', {
      mode: 0o644,
    });
    fs.chmodSync(path.join(configDir, 'claude.env'), 0o644);
    const o = buildProductionStartOptions(env, { configDir, homeDir: configDir });
    expect(o.ai).toBeUndefined();
    expect(o.aiConfigError).toContain('claude.env');
    expect(o.aiConfigError).not.toContain('sekret-value');
  });
});

describe('기동 시 실행기 등록 로그', () => {
  it('ai가 있으면 analyze·implement·merge·spec_plan이 등록되고 missing 경고가 없다', async () => {
    const env = makeEnv();
    const ai: AiAdapter = { run: () => Promise.reject(new Error('호출되면 안 됨')) };
    const s = await boot(env, { ai });
    try {
      const lines = serverLogLines(env);
      const ready = lines.find((l) => l.event === 'queue.executors_ready');
      expect(ready).toBeDefined();
      const kinds = (ready as { kinds?: string[] }).kinds ?? [];
      expect(kinds).toEqual(expect.arrayContaining(['analyze', 'implement', 'merge', 'spec_plan']));
      expect(lines.some((l) => l.event === 'queue.executors_missing')).toBe(false);
    } finally {
      await s.stop();
    }
  });

  it('ai가 없으면 analyze 실행기 없음 경고를 남긴다', async () => {
    const env = makeEnv();
    const s = await boot(env, {});
    try {
      expect(serverLogLines(env).some((l) => l.event === 'queue.executors_missing')).toBe(true);
    } finally {
      await s.stop();
    }
  });

  it('aiConfigError면 기동은 하되 ai_blocked(source config)를 켠다', async () => {
    const env = makeEnv();
    const s = await boot(env, { aiConfigError: 'AI 어댑터를 만들지 못했습니다: 테스트' });
    try {
      const repo = { db: s.db.db, clock: new FakeClock(), ids: new SequentialIdGen() };
      expect(getServerState(repo, 'ai_blocked')?.value).toMatchObject({
        blocked: true,
        source: 'config',
      });
    } finally {
      await s.stop();
    }
  });

  it('재기동하면 이전 실행 환경 오류(environment) 차단은 풀고, 샌드박스 차단은 남긴다', async () => {
    const env = makeEnv();
    const repoOf = (s: RunningServer) => ({
      db: s.db.db,
      clock: new FakeClock(),
      ids: new SequentialIdGen(),
    });
    let s = await boot(env, {});
    setServerState(repoOf(s), 'ai_blocked', {
      blocked: true,
      source: 'environment',
      reason: 'claude 인증에 실패함',
      at: 0,
    });
    await s.stop();
    s = await boot(env, {});
    try {
      expect(getServerState(repoOf(s), 'ai_blocked')).toBeUndefined();
      setServerState(repoOf(s), 'ai_blocked', {
        blocked: true,
        source: 'sandbox',
        reason: 'x',
        at: 0,
      });
    } finally {
      await s.stop();
    }
    s = await boot(env, {});
    try {
      expect(getServerState(repoOf(s), 'ai_blocked')?.value).toMatchObject({ source: 'sandbox' });
    } finally {
      await s.stop();
    }
  });
});
