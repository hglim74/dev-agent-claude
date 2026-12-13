import path from 'node:path';
import type { LightMyRequestResponse } from 'fastify';
import { describe, expect, it } from 'vitest';
import { FakeClock } from '../../src/adapters/host/clock.js';
import { SequentialIdGen } from '../../src/adapters/host/id-gen.js';
import { FakeNotifier } from '../../src/adapters/host/sd-notify.js';
import type { ServerEnv } from '../../src/config/index.js';
import { createComment, createProject, createTicket } from '../../src/db/repos/index.js';
import { createAdminAccount } from '../../src/http/auth/account.js';
import { totpCode } from '../../src/http/auth/totp.js';
import { startServer, type RunningServer } from '../../src/main.js';
import { getTestRoot } from '../harness/test-root.js';

// Step 40a: 부하 시험(NFR-7·8·10·22, 14 6.4절). `npm run test:load`로만 실행한다(`verify`에는 포함하지 않는다).
// 규모는 LOAD_TICKETS(기본 1000)·LOAD_COMMENTS(기본 10000)로 바꾼다. 전체 규모 시험은 M4 단계의 `seed:load`가 맡는다.

const ORIGIN = 'https://dev.example.test';
const HOST = 'dev.example.test';
const PASSWORD = 'correct-horse-staple-9';
let n = 0;

function makeEnv(): ServerEnv {
  const root = path.join(getTestRoot().root, `load-${++n}`);
  return {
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
}

interface Env {
  s: RunningServer;
  clock: FakeClock;
  repo: { db: RunningServer['db']['db']; clock: FakeClock; ids: SequentialIdGen };
  projectId: string;
  dataRoot: string;
  c: Client;
  stop(): Promise<void>;
}

let keyN = 0;
const uuid = (): string => `00000000-0000-4000-8000-${String(++keyN).padStart(12, '0')}`;

class Client {
  cookies = new Map<string, string>();
  csrf = '';
  constructor(private readonly s: RunningServer) {}

  async call(
    method: string,
    url: string,
    payload?: unknown,
    h: Record<string, string> = {},
    o: { raw?: Buffer | string; auth?: boolean } = {},
  ): Promise<LightMyRequestResponse> {
    const headers: Record<string, string> = {
      host: HOST,
      'x-forwarded-for': '10.0.0.1',
      'user-agent': 'vitest',
      ...h,
    };
    if (o.auth !== false && this.cookies.size > 0) {
      headers.cookie = [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
    }
    if (method !== 'GET') headers.origin = ORIGIN;
    if (o.auth !== false && this.csrf) headers['x-csrf-token'] = this.csrf;
    const res = await this.s.app.inject({
      method: method as 'GET',
      url: `/api/v1${url}`,
      headers,
      payload: (o.raw ?? payload) as object | undefined,
    });
    const raw = res.headers['set-cookie'];
    for (const ck of Array.isArray(raw) ? raw : raw ? [raw] : []) {
      const [pair = ''] = ck.split(';');
      const i = pair.indexOf('=');
      this.cookies.set(pair.slice(0, i), pair.slice(i + 1));
    }
    return res;
  }

  /** 멱등성 키가 필요한 요청 */
  post(url: string, payload?: unknown, key = uuid(), h: Record<string, string> = {}) {
    return this.call('POST', url, payload, { 'idempotency-key': key, ...h });
  }

  async login(clock: FakeClock): Promise<void> {
    const l = (
      await this.call('POST', '/auth/login', { username: 'admin', password: PASSWORD })
    ).json<{
      challengeToken: string;
    }>();
    const sec = (
      await this.call('POST', '/auth/totp/enroll', { challengeToken: l.challengeToken })
    ).json<{
      secret: string;
    }>().secret;
    const v = await this.call('POST', '/auth/totp/verify', {
      challengeToken: l.challengeToken,
      code: totpCode(sec, clock.now()),
    });
    this.csrf = v.json<{ csrfToken: string }>().csrfToken;
    this.secret = sec;
  }
  secret = '';
}

async function boot(): Promise<Env> {
  const clock = new FakeClock();
  const ids = new SequentialIdGen();
  const env = makeEnv();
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
  });
  const repo = { db: s.db.db, clock, ids };
  await createAdminAccount(repo, { username: 'admin', password: PASSWORD });
  const p = createProject(repo, {
    slug: 'shop',
    ticketPrefix: 'SHOP',
    name: 'Shop',
    stack: 'node',
    folderPath: path.join(env.DATA_ROOT, '..', 'proj'),
    status: 'active',
    createdVia: 'onboarding',
  });
  const c = new Client(s);
  await c.login(clock);
  return { s, clock, repo, projectId: p.id, dataRoot: env.DATA_ROOT, c, stop: () => s.stop() };
}

const TICKETS = Number(process.env['LOAD_TICKETS'] ?? 1000);
const COMMENTS = Number(process.env['LOAD_COMMENTS'] ?? 10_000);

/** NFR-7·8·10 기준(ms) */
const LIMIT = { read: 300, heavyRead: 800, write: 500, sse: 2000 } as const;

const p95 = (xs: number[]): number => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil(s.length * 0.95) - 1)] ?? 0;
};

const report = (label: string, v: unknown): void =>
  void process.stdout.write(`${label} ${JSON.stringify(v)}\n`);

async function measure(n: number, fn: (i: number) => Promise<unknown>): Promise<number> {
  const t: number[] = [];
  for (let i = 0; i < n; i++) {
    const s = performance.now();
    const r = (await fn(i)) as { statusCode?: number; body?: string } | undefined;
    t.push(performance.now() - s);
    if (r?.statusCode !== undefined && r.statusCode >= 400) {
      throw new Error(`요청 실패 ${r.statusCode}: ${r.body}`);
    }
  }
  return p95(t);
}

describe('부하 시험(NFR-7·8·10·22)', { timeout: 300_000 }, () => {
  it('기준 부하 데이터에서 조회·쓰기·이벤트 전달이 목표 안이고, 병렬 쓰기 중에도 유지된다', async () => {
    const e = await boot();
    try {
      const keys: string[] = [];
      e.repo.db.transaction((tx) => {
        const r = { ...e.repo, db: tx as never };
        for (let i = 0; i < TICKETS; i++) {
          const t = createTicket(r, {
            projectId: e.projectId,
            type: 'issue',
            title: `부하 티켓 ${i}`,
            description: '부하 시험용 설명 '.repeat(5),
            origin: 'admin',
          });
          if (i < 50) keys.push(t.key);
          for (let c = 0; c < Math.ceil(COMMENTS / TICKETS); c++) {
            createComment(r, {
              ticketId: t.id,
              author: 'admin',
              kind: 'note',
              body: `코멘트 ${c}`,
              source: 'web',
            });
          }
        }
      });
      const get = (url: string) => e.c.call('GET', url);

      // NFR-7: 조회 p95 300ms(대시보드·검색 800ms)
      const list = await measure(100, () => get('/tickets?limit=50'));
      const detail = await measure(100, (i) => get(`/tickets/${keys[i % keys.length]}`));
      const comments = await measure(100, (i) =>
        get(`/tickets/${keys[i % keys.length]}/comments?limit=50`),
      );
      const dash = await measure(30, () => get('/dashboard'));
      const search = await measure(30, () => get('/tickets?q=%EB%B6%80%ED%95%98&limit=50'));
      report('read p95(ms)', { list, detail, comments, dash, search });
      expect(Math.max(list, detail, comments)).toBeLessThanOrEqual(LIMIT.read);
      expect(Math.max(dash, search)).toBeLessThanOrEqual(LIMIT.heavyRead);

      e.clock.advance(61_000);
      // NFR-8: 쓰기 p95 500ms
      const write = await measure(100, (i) =>
        e.c.post(`/tickets/${keys[i % keys.length]}/comments`, { body: `쓰기 ${i}` }),
      );
      report('write p95(ms)', write);
      expect(write).toBeLessThanOrEqual(LIMIT.write);

      e.clock.advance(61_000);
      // NFR-10: 상태 변경이 이벤트로 전달되는 시간(서버 안 발행→구독 지연)
      const lat: number[] = [];
      for (let i = 0; i < 30; i++) {
        const start = performance.now();
        const got = new Promise<number>((resolve) => {
          const off = e.s.bus.subscribe(() => {
            off();
            resolve(performance.now() - start);
          });
        });
        await e.c.post(`/tickets/${keys[i % keys.length]}/comments`, { body: `이벤트 ${i}` });
        lat.push(await got);
      }
      report('event p95(ms)', p95(lat));
      expect(p95(lat)).toBeLessThanOrEqual(LIMIT.sse);

      // NFR-22: 병렬 쓰기(AI 2 + 빌드 1에 해당하는 동시 작업 3개) 중에도 NFR-7·8을 만족한다.
      // 분당 600회 제한(SEC)에 걸리지 않게 시계를 앞으로 돌려 창을 비운 뒤, 요청 수를 제한해서 돌린다.
      e.clock.advance(61_000);
      const background = [0, 1, 2].map(async (w) => {
        for (let i = 0; i < 60; i++) {
          const r = await e.c.post(`/tickets/${keys[(i + w) % keys.length]}/comments`, {
            body: `병렬 ${w}-${i}`,
          });
          expect(r.statusCode, r.body).toBe(201);
        }
      });
      const [pRead, pWrite] = await Promise.all([
        measure(100, async () => {
          const r = await get('/tickets?limit=50');
          expect(r.statusCode, r.body).toBe(200);
        }),
        measure(50, async (i) => {
          const r = await e.c.post(`/tickets/${keys[i % keys.length]}/comments`, {
            body: `병렬 측정 ${i}`,
          });
          expect(r.statusCode, r.body).toBe(201);
        }),
        ...background,
      ]);
      report('parallel p95(ms)', { pRead, pWrite });
      expect(pRead).toBeLessThanOrEqual(LIMIT.read);
      expect(pWrite).toBeLessThanOrEqual(LIMIT.write);
    } finally {
      await e.stop();
    }
  });
});
