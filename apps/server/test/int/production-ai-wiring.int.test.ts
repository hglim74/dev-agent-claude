/* eslint-disable @typescript-eslint/no-explicit-any -- 응답 JSON을 느슨하게 읽는 시험 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { createProductionAiAdapter } from '../../src/adapters/ai/production.js';
import { FakeClock } from '../../src/adapters/host/clock.js';
import { SequentialIdGen } from '../../src/adapters/host/id-gen.js';
import { FakeNotifier } from '../../src/adapters/host/sd-notify.js';
import { DirectRunner } from '../../src/adapters/sandbox/direct-runner.js';
import type { SelfCheckResult } from '../../src/adapters/sandbox/self-check.js';
import type { ServerEnv } from '../../src/config/index.js';
import {
  createProject,
  createTicket,
  getServerState,
  listJobsByTicket,
  listRunsByTicket,
  type RepoDeps,
  type TicketRow,
} from '../../src/db/repos/index.js';
import { createAdminAccount } from '../../src/http/auth/account.js';
import { totpCode } from '../../src/http/auth/totp.js';
import { startServer, type RunningServer } from '../../src/main.js';
import { buildProductionStartOptions } from '../../src/production-options.js';
import { Outbox, TicketCore } from '../../src/workflows/ticket-core.js';
import { cloneOrigin, createBareOrigin, git } from '../harness/bare-repo.js';
import { getTestRoot } from '../harness/test-root.js';

// Step 6: 운영 구성(`buildProductionStartOptions` → `startServer`)으로 analyze 작업이 배정되는지 확인한다.
// 어댑터는 운영 팩토리(`createProductionAiAdapter`)를 쓰되 샌드박스만 DirectRunner, claude는 가짜 실행 파일이다.

const ORIGIN = 'https://dev.example.test';
const PASSWORD = 'correct-horse-staple-9';
const TOKEN = 'tok-secret-for-wiring-test';
const fakeClaude = path.resolve(import.meta.dirname, '../fakes/bin/claude');
let n = 0;

const good: SelfCheckResult = { ok: true, failures: [], reason: null };
const bad: SelfCheckResult = {
  ok: false,
  failures: ['~/.ssh'],
  reason: '샌드박스 자가 점검 실패: ~/.ssh',
};

function analysisStream(file: string): string {
  const payload = {
    outcome: 'completed',
    summary: '분석했습니다.',
    data: {
      causeSummary: '원인',
      impactScope: 'src',
      specVerdict: 'no_change',
      verdictReason: '코드 결함',
    },
  };
  const lines = [
    { type: 'system', subtype: 'init', session_id: '00000000-0000-4000-8000-000000000001' },
    {
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: `완료.\n\`\`\`json\n${JSON.stringify(payload)}\n\`\`\``,
      session_id: '00000000-0000-4000-8000-000000000001',
      num_turns: 1,
      total_cost_usd: 0.01,
    },
  ];
  fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  return file;
}

interface Scene {
  s: RunningServer;
  clock: FakeClock;
  repo: RepoDeps;
  core: TicketCore;
  root: string;
  env: ServerEnv;
  tokenOut: string;
  callsFile: string;
  mkTicket(): TicketRow;
  logLines(): Record<string, unknown>[];
  advance(ms: number, rounds?: number): Promise<void>;
}

async function withScene(
  o: { production: boolean; gate: { check: () => Promise<SelfCheckResult> } },
  fn: (e: Scene) => Promise<void>,
): Promise<void> {
  const root = path.join(getTestRoot().root, `prod-ai-wiring-${++n}`);
  fs.mkdirSync(root, { recursive: true });
  const env: ServerEnv = {
    PORT: 8720,
    DATA_ROOT: path.join(root, 'data'),
    PUBLIC_ORIGIN: ORIGIN,
    CLIENT_IP_HEADER: 'x-forwarded-for',
    LOG_LEVEL: 'info',
    SESSION_SECRET: Buffer.alloc(32, 7).toString('base64'),
    VAPID_PUBLIC_KEY: 'pub',
    VAPID_PRIVATE_KEY: 'priv',
    VAPID_SUBJECT: 'mailto:a@b.test',
    SYSTEM_REPO_PATH: path.join(root, 'sys'),
  };
  const gitHome = path.join(root, 'githome');
  fs.mkdirSync(gitHome, { recursive: true });
  fs.writeFileSync(
    path.join(gitHome, '.gitconfig'),
    '[user]\n\tname = t\n\temail = t@example.invalid\n[init]\n\tdefaultBranch = main\n',
  );
  process.env.HOME = gitHome;
  const bare = createBareOrigin();
  const dir = cloneOrigin(bare, path.join(root, 'proj'));
  git(dir, 'config', 'user.name', 't');
  git(dir, 'config', 'user.email', 't@example.invalid');

  // claude.env(600) + 환경 값을 기록한 뒤 가짜 claude를 부르는 감싸개
  const cfg = path.join(root, 'cfg');
  fs.mkdirSync(cfg, { recursive: true });
  fs.writeFileSync(path.join(cfg, 'claude.env'), `CLAUDE_CODE_OAUTH_TOKEN=${TOKEN}\n`, {
    mode: 0o600,
  });
  fs.chmodSync(path.join(cfg, 'claude.env'), 0o600);
  const tokenOut = path.join(root, 'token.out');
  const wrapper = path.join(root, 'bin', 'claude');
  fs.mkdirSync(path.dirname(wrapper), { recursive: true });
  fs.writeFileSync(
    wrapper,
    `#!/bin/sh\nprintf '%s' "$CLAUDE_CODE_OAUTH_TOKEN" >> "${tokenOut}"\nexec "${fakeClaude}" "$@"\n`,
    { mode: 0o755 },
  );
  fs.chmodSync(wrapper, 0o755);
  const scenarioFile = path.join(root, 'scenario.json');
  const callsFile = path.join(root, 'calls.jsonl');
  fs.writeFileSync(
    scenarioFile,
    JSON.stringify({
      calls: [
        {
          match: { jobKind: 'analyze' },
          result: analysisStream(path.join(root, 'analyze.jsonl')),
        },
      ],
    }),
  );

  const clock = new FakeClock();
  const ids = new SequentialIdGen();
  const prod = o.production
    ? buildProductionStartOptions(env, {
        configDir: cfg,
        homeDir: gitHome,
        createAdapter: (a) =>
          createProductionAiAdapter({
            ...a,
            sandbox: new DirectRunner(),
            command: wrapper,
            baseEnv: {
              PATH: process.env.PATH ?? '',
              HOME: gitHome,
              CLAUDE_FAKE_SCENARIO: scenarioFile,
              CLAUDE_FAKE_LOG: callsFile,
            },
            isRoot: false,
          }),
      })
    : {};
  const s = await startServer({
    env,
    port: 0,
    clock,
    ids,
    notifier: new FakeNotifier(),
    dbFile: ':memory:',
    watchdogMs: null,
    masterKey: Buffer.alloc(32, 9),
    milestone: 'M4',
    ...prod,
    sandboxGate: o.gate,
    resourceProbe: {
      read: () =>
        Promise.resolve({
          memoryGiB: 16,
          load: 0.1,
          loadAvg1: 0.1,
          cpuCount: 4,
          diskFreeGb: 100,
          failed: [],
        }),
    },
    homeDir: path.join(root, 'home'),
    releaseDir: path.join(root, 'home', 'apps', 'devserver'),
  });
  const repo: RepoDeps = { db: s.db.db, clock, ids };
  const core = new TicketCore({ repo, bus: s.bus, dataRoot: env.DATA_ROOT, milestone: 'M4' });
  const project = createProject(repo, {
    slug: 'shop',
    ticketPrefix: 'SHOP',
    name: 'Shop',
    stack: 'node',
    folderPath: dir,
    status: 'active',
    createdVia: 'onboarding',
  });
  const scene: Scene = {
    s,
    clock,
    repo,
    core,
    root,
    env,
    tokenOut,
    callsFile,
    mkTicket: () => {
      const t = core.tx((r) => {
        const row = createTicket(r, {
          projectId: project.id,
          type: 'issue',
          title: '로그인 오류',
          description: '잘못된 비밀번호에 500이 난다.',
          origin: 'admin',
        });
        core.registerJob(r, row);
        return row;
      });
      const outbox = new Outbox();
      outbox.push({ type: 'ticket.created', projectId: project.id, ticketId: t.id, data: {} });
      core.flush(outbox);
      return t;
    },
    logLines: () => {
      const d = path.join(env.DATA_ROOT, 'logs', 'server');
      return fs
        .readdirSync(d)
        .filter((f) => f.startsWith('server'))
        .flatMap((f) => fs.readFileSync(path.join(d, f), 'utf8').split('\n'))
        .filter(Boolean)
        .map((l) => JSON.parse(l) as Record<string, unknown>);
    },
    advance: async (ms, rounds = 1) => {
      for (let i = 0; i < rounds; i++) {
        clock.advance(ms);
        await new Promise((r) => setTimeout(r, 25));
      }
    },
  };
  try {
    await fn(scene);
  } finally {
    await s.stop();
  }
}

async function until(e: Scene, cond: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if (cond()) return;
    await e.advance(6_000);
  }
  throw new Error(`시간 안에 끝나지 않음: ${what}`);
}

describe('운영 구성으로 analyze 작업 배정 (대기열 멈춤 수정 Step 6)', { timeout: 60_000 }, () => {
  it('(a) 운영 옵션 + 가짜 claude: analyze가 running으로 바뀌고 run이 생기며 claude.env가 전달된다', async () => {
    await withScene(
      { production: true, gate: { check: () => Promise.resolve(good) } },
      async (e) => {
        const t = e.mkTicket();
        expect(listJobsByTicket(e.repo, t.id)[0]).toMatchObject({
          kind: 'analyze',
          state: 'queued',
        });
        await until(
          e,
          () => listRunsByTicket(e.repo, t.id).length > 0 && fs.existsSync(e.callsFile),
          'analyze run 생성',
        );
        expect(listRunsByTicket(e.repo, t.id).length).toBeGreaterThan(0);
        const calls = fs
          .readFileSync(e.callsFile, 'utf8')
          .split('\n')
          .filter(Boolean)
          .map((l) => JSON.parse(l) as { jobKind: string | null; callIndex: number | null });
        expect(calls.some((c) => c.jobKind === 'analyze' && c.callIndex !== null)).toBe(true);
        expect(fs.readFileSync(e.tokenOut, 'utf8')).toContain(TOKEN);
        expect(getServerState(e.repo, 'ai_blocked')).toBeFalsy();
        const lines = e.logLines();
        const ready = lines.find((l) => l.event === 'queue.executors_ready') as
          { kinds?: string[] } | undefined;
        expect(ready?.kinds).toEqual(expect.arrayContaining(['analyze', 'implement', 'merge']));
        expect(lines.some((l) => l.event === 'queue.executors_missing')).toBe(false);
      },
    );
  });

  it('(b) 어댑터 미주입: executors_missing 로그와 티켓 queue.blockedBy가 사유를 보여 준다', async () => {
    await withScene(
      { production: false, gate: { check: () => Promise.resolve(good) } },
      async (e) => {
        await createAdminAccount(e.repo, { username: 'admin', password: PASSWORD });
        const t = e.mkTicket();
        await e.advance(6_000, 5);
        expect(listJobsByTicket(e.repo, t.id)[0]?.state).toBe('queued');
        expect(listRunsByTicket(e.repo, t.id)).toHaveLength(0);
        const lines = e.logLines();
        expect(lines.some((l) => l.event === 'queue.executors_missing')).toBe(true);
        expect(
          lines.some((l) => l.event === 'queue.job_blocked' && l.reason === 'no_executor'),
        ).toBe(true);

        // HTTP 티켓 상세
        const cookies = new Map<string, string>();
        let csrf = '';
        const call = async (method: string, url: string, payload?: unknown) => {
          const headers: Record<string, string> = {
            host: 'dev.example.test',
            'x-forwarded-for': '10.0.0.1',
            'user-agent': 'vitest',
          };
          if (cookies.size > 0)
            headers.cookie = [...cookies].map(([k, v]) => `${k}=${v}`).join('; ');
          if (method !== 'GET') {
            headers.origin = ORIGIN;
            if (csrf) headers['x-csrf-token'] = csrf;
          }
          const res = await e.s.app.inject({
            method: method as 'GET',
            url: `/api/v1${url}`,
            headers,
            payload: payload as object | undefined,
          });
          const raw = res.headers['set-cookie'];
          for (const ck of Array.isArray(raw) ? raw : raw ? [raw] : []) {
            const [pair = ''] = ck.split(';');
            const i = pair.indexOf('=');
            cookies.set(pair.slice(0, i), pair.slice(i + 1));
          }
          return res;
        };
        const l = (
          await call('POST', '/auth/login', { username: 'admin', password: PASSWORD })
        ).json<{
          challengeToken: string;
        }>();
        const secret = (
          await call('POST', '/auth/totp/enroll', { challengeToken: l.challengeToken })
        ).json<{ secret: string }>().secret;
        const v = await call('POST', '/auth/totp/verify', {
          challengeToken: l.challengeToken,
          code: totpCode(secret, e.clock.now()),
        });
        csrf = v.json<{ csrfToken: string }>().csrfToken;
        const r = await call('GET', `/tickets/${t.key}`);
        expect(r.statusCode, r.body).toBe(200);
        const q = r.json<Record<string, any>>().queue;
        expect(q).toMatchObject({ state: 'queued', blockedBy: 'ai_blocked' });
        expect(String(q.blockedDetail)).toContain('실행기');
      },
    );
  });

  it('(c) 샌드박스 점검 실패: ai_blocked로 배정 0건', async () => {
    await withScene(
      { production: true, gate: { check: () => Promise.resolve(bad) } },
      async (e) => {
        const t = e.mkTicket();
        await e.advance(6_000, 8);
        expect(getServerState(e.repo, 'ai_blocked')?.value).toMatchObject({
          blocked: true,
          source: 'sandbox',
        });
        expect(listJobsByTicket(e.repo, t.id)[0]?.state).toBe('queued');
        expect(listRunsByTicket(e.repo, t.id)).toHaveLength(0);
        expect(fs.existsSync(e.callsFile)).toBe(false);
        expect(fs.existsSync(e.tokenOut)).toBe(false);
      },
    );
  });
});
