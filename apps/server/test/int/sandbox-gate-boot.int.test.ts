import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { FakeClock } from '../../src/adapters/host/clock.js';
import { SequentialIdGen } from '../../src/adapters/host/id-gen.js';
import { FakeNotifier } from '../../src/adapters/host/sd-notify.js';
import { FakeProcessTable } from '../../src/adapters/host/process-table.js';
import type { AiAdapter } from '../../src/adapters/ai/claude-adapter.js';
import type { SelfCheckResult } from '../../src/adapters/sandbox/self-check.js';
import type { ServerEnv } from '../../src/config/index.js';
import { getServerState } from '../../src/db/repos/index.js';
import { startServer, type RunningServer } from '../../src/main.js';
import { getTestRoot } from '../harness/test-root.js';

// 기동 시 SandboxGate 연결(11 SEC-22): `ai`가 있으면 배정 시작 전에 점검하고, 실패하면 `ai_blocked`를 켠다.

let n = 0;
function makeEnv(): ServerEnv {
  const root = path.join(getTestRoot().root, `sbgate-boot-${++n}`);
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

const ai: AiAdapter = { run: () => Promise.reject(new Error('호출되면 안 됨')) };

function boot(opts: {
  withAi: boolean;
  gate?: false | { check: () => Promise<SelfCheckResult> };
}): Promise<RunningServer> {
  const env = makeEnv();
  return startServer({
    env,
    port: 0,
    clock: new FakeClock(),
    ids: new SequentialIdGen(),
    notifier: new FakeNotifier(),
    dbFile: path.join(env.DATA_ROOT, '..', 'sbgate.sqlite'),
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
    ...(opts.withAi ? { ai } : {}),
    ...(opts.gate !== undefined ? { sandboxGate: opts.gate } : {}),
  });
}

const bad: SelfCheckResult = {
  ok: false,
  failures: ['~/.ssh'],
  reason: '샌드박스 자가 점검 실패: ~/.ssh',
};
const good: SelfCheckResult = { ok: true, failures: [], reason: null };

describe('기동 시 SandboxGate', () => {
  it('점검 실패 시 ai_blocked(source sandbox)를 켠다', async () => {
    const s = await boot({ withAi: true, gate: { check: () => Promise.resolve(bad) } });
    try {
      const repo = { db: s.db.db, clock: new FakeClock(), ids: new SequentialIdGen() };
      expect(getServerState(repo, 'ai_blocked')?.value).toMatchObject({
        blocked: true,
        source: 'sandbox',
      });
    } finally {
      await s.stop();
    }
  });

  it('점검 통과 시 차단하지 않는다', async () => {
    const s = await boot({ withAi: true, gate: { check: () => Promise.resolve(good) } });
    try {
      const repo = { db: s.db.db, clock: new FakeClock(), ids: new SequentialIdGen() };
      expect(getServerState(repo, 'ai_blocked')).toBeFalsy();
    } finally {
      await s.stop();
    }
  });

  it('ai가 없거나 sandboxGate:false면 점검하지 않는다', async () => {
    const calls: string[] = [];
    const check = (): Promise<SelfCheckResult> => {
      calls.push('x');
      return Promise.resolve(bad);
    };
    const a = await boot({ withAi: false, gate: { check } });
    await a.stop();
    const b = await boot({ withAi: true, gate: false });
    await b.stop();
    expect(calls).toHaveLength(0);
  });
});
