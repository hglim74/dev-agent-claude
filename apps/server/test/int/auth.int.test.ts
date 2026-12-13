import path from 'node:path';
import type { LightMyRequestResponse } from 'fastify';
import { describe, expect, it } from 'vitest';
import { FakeClock } from '../../src/adapters/host/clock.js';
import { SequentialIdGen } from '../../src/adapters/host/id-gen.js';
import { FakeNotifier } from '../../src/adapters/host/sd-notify.js';
import type { ServerEnv } from '../../src/config/index.js';
import { runAdminCommand, type AdminIo } from '../../src/cli/admin.js';
import { listAuditByTarget } from '../../src/db/repos/index.js';
import { createAdminAccount } from '../../src/http/auth/account.js';
import type { AuthService, SecurityEvent } from '../../src/http/auth/service.js';
import { totpCode } from '../../src/http/auth/totp.js';
import type { RouteRegistrar } from '../../src/http/app.js';
import { NoopSupervisor } from '../../src/lifecycle.js';
import { startServer, type RunningServer } from '../../src/main.js';
import { getTestRoot } from '../harness/test-root.js';

const ORIGIN = 'https://dev.example.test';
const HOST = 'dev.example.test';
const PASSWORD = 'correct-horse-staple-9';
const SESSION_SECRET = Buffer.alloc(32, 7);
const MASTER_KEY = Buffer.alloc(32, 9);
let n = 0;

function makeEnv(): ServerEnv {
  const root = path.join(getTestRoot().root, `auth-int-${++n}`);
  return {
    PORT: 8720,
    DATA_ROOT: path.join(root, 'data'),
    PUBLIC_ORIGIN: ORIGIN,
    CLIENT_IP_HEADER: 'x-forwarded-for',
    LOG_LEVEL: 'info',
    SESSION_SECRET: SESSION_SECRET.toString('base64'),
    VAPID_PUBLIC_KEY: 'pub',
    VAPID_PRIVATE_KEY: 'priv',
    VAPID_SUBJECT: 'mailto:a@b.test',
    SYSTEM_REPO_PATH: path.join(root, 'sys'),
  };
}

let svc: AuthService | null = null;

const routes: RouteRegistrar = (api) => {
  svc = api.authz.service;
  api.get('/whoami', async (r) => ({ userId: r.userId }));
  api.post('/make', { config: { idempotent: true } }, async (r, reply) =>
    reply.code(201).send({ by: r.userId }),
  );
  api.delete('/danger', { preHandler: [api.authz.requireReauth] }, async () => ({ done: true }));
};

interface Ctx {
  s: RunningServer;
  clock: FakeClock;
  events: SecurityEvent[];
  repo: { db: RunningServer['db']['db']; clock: FakeClock; ids: SequentialIdGen };
}

async function boot(withAccount = true): Promise<Ctx> {
  const clock = new FakeClock();
  const ids = new SequentialIdGen();
  const events: SecurityEvent[] = [];
  const s = await startServer({
    env: makeEnv(),
    port: 0,
    clock,
    ids,
    notifier: new FakeNotifier(),
    dbFile: ':memory:',
    watchdogMs: null,
    // 큐는 이 시험의 관심사가 아니고, 며칠씩 시계를 돌리면 5초 배정 타이머가 수십만 번 돈다
    supervisor: new NoopSupervisor(),
    routes,
    masterKey: MASTER_KEY,
    onSecurityEvent: (e) => events.push(e),
  });
  const repo = { db: s.db.db, clock, ids };
  if (withAccount) await createAdminAccount(repo, { username: 'admin', password: PASSWORD });
  return { s, clock, events, repo };
}

/** 쿠키 보관과 CSRF 헤더를 흉내 내는 시험용 클라이언트 */
class Client {
  cookies = new Map<string, string>();
  csrf = '';
  constructor(
    private readonly ctx: Ctx,
    private readonly ip = '10.0.0.1',
  ) {}

  req(
    method: string,
    url: string,
    payload?: unknown,
    o: { csrf?: string | null; origin?: string | null } = {},
  ): Promise<LightMyRequestResponse> {
    const headers: Record<string, string> = {
      host: HOST,
      'x-forwarded-for': this.ip,
      'user-agent': 'vitest',
    };
    if (this.cookies.size > 0) {
      headers.cookie = [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
    }
    if (method !== 'GET') headers.origin = o.origin === null ? '' : (o.origin ?? ORIGIN);
    if (o.origin === null) delete headers.origin;
    const csrf = o.csrf === undefined ? this.csrf : o.csrf;
    if (csrf) headers['x-csrf-token'] = csrf;
    return this.ctx.s.app.inject({
      method: method as 'GET',
      url: `/api/v1${url}`,
      headers,
      payload: payload as object | undefined,
    });
  }

  private absorb(res: LightMyRequestResponse): void {
    const raw = res.headers['set-cookie'];
    for (const c of Array.isArray(raw) ? raw : raw ? [raw] : []) {
      const [pair = ''] = c.split(';');
      const i = pair.indexOf('=');
      const name = pair.slice(0, i);
      const value = pair.slice(i + 1);
      if (/Max-Age=0/.test(c)) this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
  }

  async login(password = PASSWORD): Promise<LightMyRequestResponse> {
    return this.req('POST', '/auth/login', { username: 'admin', password });
  }

  /** 암호 → (등록 또는 코드) → 세션. 등록이면 비밀키·복구 코드를 돌려 준다. */
  async fullLogin(secret?: string): Promise<{ secret: string; recoveryCodes: string[] | null }> {
    const l = (await this.login()).json<{ next: string; challengeToken: string }>();
    let sec = secret;
    if (l.next === 'totp_enroll') {
      sec = (
        await this.req('POST', '/auth/totp/enroll', { challengeToken: l.challengeToken })
      ).json<{ secret: string }>().secret;
    }
    if (!sec) throw new Error('secret 필요');
    const v = await this.req('POST', '/auth/totp/verify', {
      challengeToken: l.challengeToken,
      code: totpCode(sec, this.ctx.clock.now()),
    });
    if (v.statusCode !== 200) throw new Error(`verify ${v.statusCode} ${v.body}`);
    this.absorb(v);
    const body = v.json<{ csrfToken: string; recoveryCodes: string[] | null }>();
    this.csrf = body.csrfToken;
    return { secret: sec, recoveryCodes: body.recoveryCodes };
  }

  async raw(
    method: string,
    url: string,
    payload?: unknown,
    o?: Parameters<Client['req']>[3],
  ): Promise<LightMyRequestResponse> {
    const r = await this.req(method, url, payload, o);
    this.absorb(r);
    return r;
  }
}

const actions = (c: Ctx): string[] =>
  (
    c.s.db.sqlite.prepare('SELECT action, result FROM audit_logs ORDER BY rowid').all() as {
      action: string;
      result: string;
    }[]
  ).map((r) => `${r.action}:${r.result}`);

describe('인증(Step 11) [SEC-1~33·37]', () => {
  it('계정이 없으면 로그인을 포함한 모든 API가 503 setup_required이고 생성 명령을 안내한다(SEC-1)', async () => {
    const c = await boot(false);
    try {
      const cl = new Client(c);
      for (const [m, u] of [
        ['POST', '/auth/login'],
        ['GET', '/session'],
        ['GET', '/whoami'],
      ] as const) {
        const r = await cl.req(m, u, m === 'POST' ? { username: 'a', password: 'b' } : undefined);
        expect(r.statusCode).toBe(503);
        const e = r.json<{ error: { code: string; details: { message: string }[] } }>().error;
        expect(e.code).toBe('setup_required');
        expect(e.details[0]?.message).toBe('devserver admin create');
      }
      // /healthz는 /api/v1 밖이라 영향이 없다.
      const h = await c.s.app.inject({ url: '/healthz', headers: { host: HOST } });
      expect(h.statusCode).toBe(200);
      // 계정을 만들면 같은 프로세스가 곧바로 로그인을 받는다.
      await createAdminAccount(c.repo, { username: 'admin', password: PASSWORD });
      expect((await cl.login()).statusCode).toBe(200);
    } finally {
      await c.s.stop();
    }
  });

  it('암호만으로는 세션이 없다: 등록 → 코드 확인 후에야 쿠키가 생기고 복구 코드 10개를 한 번 보여 준다(SEC-2·3)', async () => {
    const c = await boot();
    try {
      const cl = new Client(c);
      const l = await cl.login();
      expect(l.statusCode).toBe(200);
      const lb = l.json<{ next: string; challengeToken: string; expiresAt: number }>();
      expect(lb.next).toBe('totp_enroll');
      expect(lb.expiresAt).toBe(c.clock.now() + 5 * 60_000);
      expect(l.headers['set-cookie']).toBeUndefined();
      expect((await cl.req('GET', '/session')).statusCode).toBe(401);

      const en = await cl.req('POST', '/auth/totp/enroll', { challengeToken: lb.challengeToken });
      const { secret, otpauthUri } = en.json<{ secret: string; otpauthUri: string }>();
      expect(otpauthUri).toContain(secret);
      // 같은 challenge로 다시 부르면 같은 비밀키
      const en2 = await cl.req('POST', '/auth/totp/enroll', { challengeToken: lb.challengeToken });
      expect(en2.json<{ secret: string }>().secret).toBe(secret);

      const bad = await cl.req('POST', '/auth/totp/verify', {
        challengeToken: lb.challengeToken,
        code: '000000',
      });
      expect(bad.statusCode).toBe(401);
      expect(bad.json<{ error: { message: string } }>().error.message).toBe(
        '로그인할 수 없습니다.',
      );
      expect(bad.headers['set-cookie']).toBeUndefined();

      const v = await cl.req('POST', '/auth/totp/verify', {
        challengeToken: lb.challengeToken,
        code: totpCode(secret, c.clock.now()),
      });
      expect(v.statusCode).toBe(200);
      const setCookie = v.headers['set-cookie'] as string[];
      const sess = setCookie.find((x) => x.startsWith('__Host-ds_session='));
      expect(sess).toMatch(/; Path=\/; Secure; HttpOnly; SameSite=Lax; Max-Age=2592000$/);
      expect(setCookie.find((x) => x.startsWith('__Host-ds_device='))).toMatch(/Max-Age=7776000/);
      const body = v.json<{ recoveryCodes: string[]; user: { username: string; role: string } }>();
      expect(body.recoveryCodes).toHaveLength(10);
      expect(new Set(body.recoveryCodes).size).toBe(10);
      expect(body.user).toMatchObject({ username: 'admin', role: 'admin' });

      // 비밀키·복구 코드 원문은 DB 파일 어디에도 없다(SEC-28).
      const dump = JSON.stringify(
        c.s.db.sqlite
          .prepare('SELECT * FROM secret_refs')
          .all()
          .map((r) => Buffer.from(JSON.stringify(r))),
      );
      expect(dump).not.toContain(secret);
      const rows = c.s.db.sqlite.prepare('SELECT name FROM secret_refs ORDER BY name').all();
      expect(rows).toEqual([
        { name: expect.stringMatching(/^totp_recovery:/) },
        { name: expect.stringMatching(/^totp_secret:/) },
      ]);

      // 이미 등록한 계정은 totp 단계 → enroll 409
      const cl2 = new Client(c, '10.0.0.2');
      const l2 = (await cl2.login()).json<{ next: string; challengeToken: string }>();
      expect(l2.next).toBe('totp');
      const again = await cl2.req('POST', '/auth/totp/enroll', {
        challengeToken: l2.challengeToken,
      });
      expect(again.statusCode).toBe(409);
      expect(again.json<{ error: { code: string } }>().error.code).toBe('totp_already_enrolled');
    } finally {
      await c.s.stop();
    }
  });

  it('같은 TOTP 코드는 두 번 쓸 수 없고 다음 구간 코드는 된다(SEC-2)', async () => {
    const c = await boot();
    try {
      const a = new Client(c);
      const { secret } = await a.fullLogin();
      const b = new Client(c, '10.0.0.2');
      const l = (await b.login()).json<{ challengeToken: string }>();
      const reused = await b.req('POST', '/auth/totp/verify', {
        challengeToken: l.challengeToken,
        code: totpCode(secret, c.clock.now()),
      });
      expect(reused.statusCode).toBe(401);
      c.clock.advance(30_000);
      const next = await b.req('POST', '/auth/totp/verify', {
        challengeToken: l.challengeToken,
        code: totpCode(secret, c.clock.now()),
      });
      expect(next.statusCode).toBe(200);
      expect(next.json<{ recoveryCodes: unknown }>().recoveryCodes).toBeNull();
      // 같은 challenge는 일회용
      const c3 = await b.req('POST', '/auth/totp/verify', {
        challengeToken: l.challengeToken,
        code: totpCode(secret, c.clock.now() + 30_000),
      });
      expect(c3.statusCode).toBe(401);
      expect(c3.json<{ error: { code: string } }>().error.code).toBe('challenge_expired');
    } finally {
      await c.s.stop();
    }
  });

  it('challenge는 5분 뒤 만료되고 잘못된 입력은 400이다', async () => {
    const c = await boot();
    try {
      const cl = new Client(c);
      const l = (await cl.login()).json<{ challengeToken: string }>();
      expect((await cl.req('POST', '/auth/login', { username: 'admin' })).statusCode).toBe(400);
      const both = await cl.req('POST', '/auth/totp/verify', {
        challengeToken: l.challengeToken,
        code: '123456',
        recoveryCode: 'aaaaa-bbbbb',
      });
      expect(both.statusCode).toBe(400);
      c.clock.advance(5 * 60_000);
      const e = await cl.req('POST', '/auth/totp/enroll', { challengeToken: l.challengeToken });
      expect(e.json<{ error: { code: string } }>().error.code).toBe('challenge_expired');
      const v = await cl.req('POST', '/auth/totp/verify', {
        challengeToken: 'nope',
        code: '123456',
      });
      expect(v.json<{ error: { code: string } }>().error.code).toBe('challenge_expired');
      // 등록 단계에서 코드 없이(복구 코드만) 보내면 실패
      const l2 = (await cl.login()).json<{ challengeToken: string }>();
      const r = await cl.req('POST', '/auth/totp/verify', {
        challengeToken: l2.challengeToken,
        recoveryCode: 'aaaaa-bbbbb',
      });
      expect(r.statusCode).toBe(401);
      // enroll 없이 code만 보내도 실패
      const r2 = await cl.req('POST', '/auth/totp/verify', {
        challengeToken: l2.challengeToken,
        code: '123456',
      });
      expect(r2.statusCode).toBe(401);
    } finally {
      await c.s.stop();
    }
  });

  it('계정 연속 실패 5회면 올바른 암호도 새 기기에서 거부하고, 기기 쿠키가 있으면 통과한다(SEC-5·6)', async () => {
    const c = await boot();
    try {
      const known = new Client(c, '10.0.0.9');
      const { secret } = await known.fullLogin();
      const deviceCookie = known.cookies.get('__Host-ds_device');
      expect(deviceCookie).toBeTruthy();
      expect(c.events.map((e) => e.kind)).toEqual(['new_device']);

      for (let i = 0; i < 5; i += 1) {
        const attacker = new Client(c, `10.1.0.${i}`);
        const r = await attacker.login('wrong-password-123');
        expect(r.statusCode).toBe(401);
        expect(r.json<{ error: { message: string } }>().error.message).toBe(
          '로그인할 수 없습니다.',
        );
      }
      expect(c.events.filter((e) => e.kind === 'lockout')).toHaveLength(1);
      const lock = c.events.find((e) => e.kind === 'lockout');
      expect(lock?.ip).toBe('10.1.0.4');
      expect(lock?.at).toBe(c.clock.now());

      const fresh = new Client(c, '10.2.0.1');
      const denied = await fresh.login();
      expect(denied.statusCode).toBe(401);
      expect(denied.json<{ error: { message: string } }>().error.message).toBe(
        '로그인할 수 없습니다.',
      );

      const withDevice = new Client(c, '10.2.0.2');
      withDevice.cookies.set('__Host-ds_device', deviceCookie ?? '');
      expect((await withDevice.login()).statusCode).toBe(200);
      c.clock.advance(30_000);
      // 기기 쿠키가 있으면 TOTP 단계도 통과하고 새 기기 알림이 더 생기지 않는다
      await withDevice.fullLogin(secret);
      expect(c.events.filter((e) => e.kind === 'new_device')).toHaveLength(1);
      expect(withDevice.cookies.get('__Host-ds_device')).toBe(deviceCookie);

      // 15분 뒤에는 새 기기도 풀린다
      c.clock.advance(15 * 60_000);
      expect((await fresh.login()).statusCode).toBe(200);
      expect(actions(c)).toContain('auth.lockout:denied');
    } finally {
      await c.s.stop();
    }
  });

  it('TOTP·복구 코드 실패도 계정 잠금에 센다', async () => {
    const c = await boot();
    try {
      const a = new Client(c);
      const { secret } = await a.fullLogin();
      for (let i = 0; i < 5; i += 1) {
        const b = new Client(c, `10.3.0.${i}`);
        const l = (await b.login()).json<{ challengeToken?: string }>();
        const r = await b.req('POST', '/auth/totp/verify', {
          challengeToken: l.challengeToken,
          ...(i % 2 === 0 ? { code: '000000' } : { recoveryCode: 'zzzzz-zzzzz' }),
        });
        expect(r.statusCode).toBe(401);
      }
      const late = new Client(c, '10.3.1.1');
      expect((await late.login()).statusCode).toBe(401);
      void secret;
    } finally {
      await c.s.stop();
    }
  });

  it('IP당 실패 10회/15분이면 그 IP를 15분 막는다(429, SEC-5)', async () => {
    const c = await boot();
    try {
      const cl = new Client(c, '10.4.0.1');
      for (let i = 0; i < 10; i += 1) {
        const r = await cl.req('POST', '/auth/login', {
          username: `nobody${i}`,
          password: 'x'.repeat(12),
        });
        expect(r.statusCode).toBe(401);
      }
      const blocked = await cl.login();
      expect(blocked.statusCode).toBe(429);
      expect(blocked.json<{ error: { code: string } }>().error.code).toBe('login_blocked');
      expect(Number(blocked.headers['retry-after'])).toBe(900);
      // 다른 IP는 영향 없음
      expect((await new Client(c, '10.4.0.2').login()).statusCode).toBe(200);
      // 막힌 동안 enroll·verify도 막는다
      const enr = await cl.req('POST', '/auth/totp/enroll', { challengeToken: 'x' });
      expect(enr.statusCode).toBe(429);
      c.clock.advance(15 * 60_000 + 1);
      expect((await cl.login()).statusCode).toBe(200);
      expect(c.events.some((e) => e.kind === 'ip_block')).toBe(true);
      // 실패 창(15분)이 지나면 횟수가 새로 시작한다
      for (let i = 0; i < 9; i += 1)
        await cl.req('POST', '/auth/login', { username: 'x', password: 'y' });
      c.clock.advance(16 * 60_000);
      for (let i = 0; i < 9; i += 1)
        await cl.req('POST', '/auth/login', { username: 'x', password: 'y' });
      expect((await cl.login()).statusCode).toBe(200);
    } finally {
      await c.s.stop();
    }
  });

  it('복구 코드는 한 번만 쓰이고 감사 로그에 남는다(SEC-2)', async () => {
    const c = await boot();
    try {
      const a = new Client(c);
      const { recoveryCodes } = await a.fullLogin();
      const code = recoveryCodes?.[0] ?? '';
      const b = new Client(c, '10.5.0.1');
      const l = (await b.login()).json<{ challengeToken: string }>();
      const ok = await b.req('POST', '/auth/totp/verify', {
        challengeToken: l.challengeToken,
        recoveryCode: code.toUpperCase(),
      });
      expect(ok.statusCode).toBe(200);
      const b2 = new Client(c, '10.5.0.2');
      const l2 = (await b2.login()).json<{ challengeToken: string }>();
      const again = await b2.req('POST', '/auth/totp/verify', {
        challengeToken: l2.challengeToken,
        recoveryCode: code,
      });
      expect(again.statusCode).toBe(401);
      expect(actions(c)).toContain('auth.recovery_code_use:success');
    } finally {
      await c.s.stop();
    }
  });

  it('세션: 유휴 7일·최대 30일 만료, 폐기, 로그아웃(SEC-3·4)', async () => {
    const c = await boot();
    try {
      const a = new Client(c);
      await a.fullLogin();
      expect((await a.req('GET', '/whoami')).json<{ userId: string }>().userId).toBeTruthy();
      c.clock.advance(6 * 86_400_000);
      expect((await a.req('GET', '/session')).statusCode).toBe(200);
      c.clock.advance(6 * 86_400_000);
      expect((await a.req('GET', '/session')).statusCode).toBe(200);
      // 유휴 7일 초과
      c.clock.advance(7 * 86_400_000);
      expect((await a.req('GET', '/session')).statusCode).toBe(401);
    } finally {
      await c.s.stop();
    }
  });

  it('최대 30일, 로그아웃·개별·전체 폐기, 다른 세션 목록', async () => {
    const c = await boot();
    try {
      const a = new Client(c);
      const { secret } = await a.fullLogin();
      c.clock.advance(30_000);
      const b = new Client(c, '10.6.1.1');
      await b.fullLogin(secret);
      c.clock.advance(30_000);
      const d = new Client(c, '10.6.1.2');
      await d.fullLogin(secret);

      const list = (await a.req('GET', '/auth/sessions')).json<{
        items: { id: string; current: boolean; userAgent: string; ip: string }[];
      }>().items;
      expect(list).toHaveLength(3);
      expect(list.filter((s) => s.current)).toHaveLength(1);
      expect(list[0]?.userAgent).toBe('vitest');

      // 개별 폐기
      const target = list.find((s) => !s.current && s.ip === '10.6.1.1');
      expect((await a.raw('DELETE', `/auth/sessions/${target?.id}`)).statusCode).toBe(204);
      expect((await b.req('GET', '/session')).statusCode).toBe(401);
      expect((await a.raw('DELETE', `/auth/sessions/${target?.id}`)).statusCode).toBe(404);
      expect((await a.raw('DELETE', '/auth/sessions/없는-세션')).statusCode).toBe(404);

      // 다른 세션 전체 폐기
      expect((await a.raw('DELETE', '/auth/sessions?scope=others')).statusCode).toBe(204);
      expect((await d.req('GET', '/session')).statusCode).toBe(401);
      expect((await a.req('GET', '/session')).statusCode).toBe(200);
      expect((await a.raw('DELETE', '/auth/sessions?scope=bad')).statusCode).toBe(400);

      // 로그아웃
      expect((await a.raw('POST', '/auth/logout')).statusCode).toBe(204);
      expect(a.cookies.has('__Host-ds_session')).toBe(false);
      expect((await a.req('GET', '/session')).statusCode).toBe(401);

      // 전체 폐기(현재 세션 포함)
      const e = new Client(c, '10.6.2.1');
      c.clock.advance(30_000);
      await e.fullLogin(secret);
      expect((await e.raw('DELETE', '/auth/sessions?scope=all')).statusCode).toBe(204);
      expect((await e.req('GET', '/session')).statusCode).toBe(401);
      // 자기 세션 ID로 폐기해도 쿠키를 지운다
      const f = new Client(c, '10.6.2.2');
      c.clock.advance(30_000);
      await f.fullLogin(secret);
      const me = (await f.req('GET', '/auth/sessions')).json<{ items: { id: string }[] }>()
        .items[0];
      expect((await f.raw('DELETE', `/auth/sessions/${me?.id}`)).statusCode).toBe(204);
      expect(f.cookies.has('__Host-ds_session')).toBe(false);

      // 최대 30일: 6일마다 써도 30일 시점에 끊긴다
      const g = new Client(c, '10.6.3.1');
      c.clock.advance(30_000);
      await g.fullLogin(secret);
      for (let day = 0; day < 4; day += 1) {
        c.clock.advance(6 * 86_400_000);
        expect((await g.req('GET', '/session')).statusCode).toBe(200);
      }
      c.clock.advance(6 * 86_400_000 + 1000);
      expect((await g.req('GET', '/session')).statusCode).toBe(401);
      expect(
        c.s.db.sqlite
          .prepare("SELECT COUNT(*) AS n FROM audit_logs WHERE action='auth.session_revoke'")
          .get(),
      ).toMatchObject({ n: 4 });
    } finally {
      await c.s.stop();
    }
  });

  it('CSRF: 토큰 없음·틀림·다른 Origin은 403이고 감사 행이 남는다. GET은 토큰이 필요 없다(SEC-12)', async () => {
    const c = await boot();
    try {
      const a = new Client(c);
      await a.fullLogin();
      expect((await a.req('GET', '/session')).statusCode).toBe(200);
      const none = await a.req(
        'POST',
        '/auth/reauth',
        { password: PASSWORD, code: '123456' },
        { csrf: null },
      );
      expect(none.statusCode).toBe(403);
      expect(none.json<{ error: { code: string } }>().error.code).toBe('csrf_failed');
      const wrong = await a.req('POST', '/auth/logout', undefined, { csrf: 'x'.repeat(43) });
      expect(wrong.statusCode).toBe(403);
      const foreign = await a.req('POST', '/auth/logout', undefined, {
        origin: 'https://evil.example',
      });
      expect(foreign.statusCode).toBe(403);
      const noOrigin = await a.req('POST', '/auth/logout', undefined, { origin: null });
      expect(noOrigin.statusCode).toBe(403);
      // 세션은 그대로 살아 있다
      expect((await a.req('GET', '/session')).statusCode).toBe(200);
      expect(actions(c).filter((x) => x === 'request.csrf_denied:denied')).toHaveLength(4);
      // 세션 응답의 토큰은 로그인 때 받은 값과 같다
      const s = (await a.req('GET', '/session')).json<{
        csrfToken: string;
        reauthUntil: unknown;
      }>();
      expect(s.csrfToken).toBe(a.csrf);
      expect(s.reauthUntil).toBeNull();
    } finally {
      await c.s.stop();
    }
  });

  it('로그인 요청은 Origin만 검사한다(CSRF 토큰 없이 통과, 다른 Origin은 403)', async () => {
    const c = await boot();
    try {
      const cl = new Client(c);
      expect(
        (
          await cl.req(
            'POST',
            '/auth/login',
            { username: 'admin', password: PASSWORD },
            { origin: 'https://evil.example' },
          )
        ).statusCode,
      ).toBe(403);
      expect((await cl.login()).statusCode).toBe(200);
    } finally {
      await c.s.stop();
    }
  });

  it('재인증: 10분 안에만 통과하고 아니면 403이며 상태가 바뀌지 않는다(SEC-8, SEC-34)', async () => {
    const c = await boot();
    try {
      const a = new Client(c);
      const { secret } = await a.fullLogin();
      const before = await a.req('DELETE', '/danger');
      expect(before.statusCode).toBe(403);
      expect(before.json<{ error: { code: string } }>().error.code).toBe('reauth_required');
      expect(actions(c)).toContain('request.reauth_denied:denied');

      // 비밀번호 변경도 재인증 필요 — 거부되면 기존 암호가 그대로
      const denied = await a.req('PUT', '/auth/password', { newPassword: 'another-long-secret-1' });
      expect(denied.statusCode).toBe(403);
      expect((await new Client(c, '10.7.0.1').login()).statusCode).toBe(200);

      // 틀린 재인증
      c.clock.advance(30_000);
      const bad = await a.req('POST', '/auth/reauth', {
        password: 'wrong-wrong-wrong',
        code: totpCode(secret, c.clock.now()),
      });
      expect(bad.statusCode).toBe(403);
      expect(bad.json<{ error: { code: string } }>().error.code).toBe('reauth_failed');
      const badCode = await a.req('POST', '/auth/reauth', { password: PASSWORD, code: '000000' });
      expect(badCode.json<{ error: { code: string } }>().error.code).toBe('reauth_failed');

      const ok = await a.req('POST', '/auth/reauth', {
        password: PASSWORD,
        code: totpCode(secret, c.clock.now()),
      });
      expect(ok.statusCode).toBe(200);
      expect(ok.json<{ reauthUntil: number }>().reauthUntil).toBe(c.clock.now() + 600_000);
      expect((await a.req('GET', '/session')).json<{ reauthUntil: number }>().reauthUntil).toBe(
        c.clock.now() + 600_000,
      );
      expect((await a.req('DELETE', '/danger')).statusCode).toBe(200);
      c.clock.advance(9 * 60_000);
      expect((await a.req('DELETE', '/danger')).statusCode).toBe(200);
      c.clock.advance(2 * 60_000);
      expect((await a.req('DELETE', '/danger')).statusCode).toBe(403);
      expect(
        (await a.req('GET', '/session')).json<{ reauthUntil: unknown }>().reauthUntil,
      ).toBeNull();
      expect(actions(c)).toEqual(
        expect.arrayContaining(['auth.reauth:success', 'auth.reauth:failure']),
      );
    } finally {
      await c.s.stop();
    }
  });

  it('암호 변경: 약한 암호는 400, 성공하면 다른 세션을 폐기하고 새 암호로만 로그인한다(SEC-4)', async () => {
    const c = await boot();
    try {
      const a = new Client(c);
      const { secret } = await a.fullLogin();
      c.clock.advance(30_000);
      const b = new Client(c, '10.8.0.1');
      await b.fullLogin(secret);
      c.clock.advance(30_000);
      await a.req('POST', '/auth/reauth', {
        password: PASSWORD,
        code: totpCode(secret, c.clock.now()),
      });

      const weak = await a.req('PUT', '/auth/password', { newPassword: 'short' });
      expect(weak.statusCode).toBe(400);
      expect(weak.json<{ error: { code: string } }>().error.code).toBe('weak_password');
      expect(
        (await a.req('PUT', '/auth/password', { newPassword: 'Password1234' })).statusCode,
      ).toBe(400);

      expect(
        (await a.req('PUT', '/auth/password', { newPassword: 'brand-new-secret-77' })).statusCode,
      ).toBe(204);
      expect((await b.req('GET', '/session')).statusCode).toBe(401);
      expect((await a.req('GET', '/session')).statusCode).toBe(200);
      const cl = new Client(c, '10.8.0.2');
      expect((await cl.login()).statusCode).toBe(401);
      expect((await cl.login('brand-new-secret-77')).statusCode).toBe(200);
      expect(actions(c)).toEqual(
        expect.arrayContaining(['auth.password_change:success', 'auth.password_change:failure']),
      );
    } finally {
      await c.s.stop();
    }
  });

  it('2단계 인증 재설정: 확인 전까지 기존 값 유지, 확인하면 새 복구 코드와 다른 세션 폐기', async () => {
    const c = await boot();
    try {
      const a = new Client(c);
      const { secret } = await a.fullLogin();
      c.clock.advance(30_000);
      const b = new Client(c, '10.9.0.1');
      await b.fullLogin(secret);
      c.clock.advance(30_000);
      await a.req('POST', '/auth/reauth', {
        password: PASSWORD,
        code: totpCode(secret, c.clock.now()),
      });

      const reset = (await a.req('POST', '/auth/totp/reset')).json<{
        secret: string;
        otpauthUri: string;
      }>();
      expect(reset.secret).not.toBe(secret);
      // 확인 전에는 기존 비밀키로 로그인된다
      c.clock.advance(30_000);
      const mid = new Client(c, '10.9.0.2');
      await mid.fullLogin(secret);
      c.clock.advance(30_000);

      const badConfirm = await a.req('POST', '/auth/totp/confirm', { code: '000000' });
      expect(badConfirm.statusCode).toBe(400);
      expect(badConfirm.json<{ error: { code: string } }>().error.code).toBe('invalid_code');
      const conf = await a.req('POST', '/auth/totp/confirm', {
        code: totpCode(reset.secret, c.clock.now()),
      });
      expect(conf.statusCode).toBe(200);
      expect(conf.json<{ recoveryCodes: string[] }>().recoveryCodes).toHaveLength(10);
      expect((await b.req('GET', '/session')).statusCode).toBe(401);
      expect((await mid.req('GET', '/session')).statusCode).toBe(401);
      // 확인 없이 confirm만 다시 부르면 대기 값이 없어 실패
      const again = await a.req('POST', '/auth/totp/confirm', {
        code: totpCode(reset.secret, c.clock.now() + 30_000),
      });
      expect(again.statusCode).toBe(400);
      // 이제 새 비밀키로 로그인
      c.clock.advance(60_000);
      const n2 = new Client(c, '10.9.0.3');
      await n2.fullLogin(reset.secret);

      // 복구 코드 재발급
      const codes = (await a.req('POST', '/auth/recovery-codes')).json<{
        recoveryCodes: string[];
      }>();
      expect(codes.recoveryCodes).toHaveLength(10);
      expect(actions(c)).toEqual(
        expect.arrayContaining(['auth.2fa_change:success', 'auth.2fa_change:failure']),
      );
    } finally {
      await c.s.stop();
    }
  });

  it('세션당 분당 600회를 넘으면 429와 Retry-After, 1분 뒤 풀린다(SEC-11)', async () => {
    const c = await boot();
    try {
      const a = new Client(c);
      await a.fullLogin();
      let last = 0;
      for (let i = 0; i < 600; i += 1) last = (await a.req('GET', '/session')).statusCode;
      expect(last).toBe(200);
      const r = await a.req('GET', '/session');
      expect(r.statusCode).toBe(429);
      expect(r.json<{ error: { code: string } }>().error.code).toBe('rate_limited');
      expect(Number(r.headers['retry-after'])).toBeGreaterThan(0);
      c.clock.advance(60_000);
      expect((await a.req('GET', '/session')).statusCode).toBe(200);
    } finally {
      await c.s.stop();
    }
  });

  it('인증 후 request.userId가 채워져 멱등성 라우트가 동작하고, 미인증은 401이다', async () => {
    const c = await boot();
    try {
      const a = new Client(c);
      expect((await a.req('GET', '/whoami')).statusCode).toBe(401);
      expect((await a.req('GET', '/없는-경로')).statusCode).toBe(404);
      await a.fullLogin();
      expect((await a.req('GET', '/없는-경로')).statusCode).toBe(404);
      const key = '123e4567-e89b-42d3-a456-426614174000';
      const post = async (): Promise<LightMyRequestResponse> => {
        const headers = {
          host: HOST,
          origin: ORIGIN,
          'x-forwarded-for': '10.0.0.1',
          'x-csrf-token': a.csrf,
          'idempotency-key': key,
          cookie: [...a.cookies].map(([k, v]) => `${k}=${v}`).join('; '),
        };
        return c.s.app.inject({ method: 'POST', url: '/api/v1/make', headers, payload: {} });
      };
      const r = await post();
      expect(r.statusCode).toBe(201);
      expect((await post()).statusCode).toBe(201);
    } finally {
      await c.s.stop();
    }
  });

  it('비활성 계정의 세션은 401이다', async () => {
    const c = await boot();
    try {
      const a = new Client(c);
      await a.fullLogin();
      c.s.db.sqlite.prepare('UPDATE users SET disabled_at = 1').run();
      expect((await a.req('GET', '/session')).statusCode).toBe(401);
      expect((await new Client(c, '10.0.1.1').login()).statusCode).toBe(401);
    } finally {
      await c.s.stop();
    }
  });

  it('감사 로그는 로그인 성공·실패·로그아웃을 담고 비밀값을 담지 않는다(SEC-36)', async () => {
    const c = await boot();
    try {
      const a = new Client(c);
      const { secret, recoveryCodes } = await a.fullLogin();
      await new Client(c, '10.0.2.1').login('wrong-password-123');
      await a.raw('POST', '/auth/logout');
      const acts = actions(c);
      expect(acts).toEqual(
        expect.arrayContaining([
          'admin.create:success',
          'auth.login:success',
          'auth.login:failure',
          'auth.logout:success',
        ]),
      );
      const all = JSON.stringify(c.s.db.sqlite.prepare('SELECT * FROM audit_logs').all());
      for (const secretValue of [PASSWORD, secret, ...(recoveryCodes ?? [])]) {
        expect(all).not.toContain(secretValue);
      }
      const ips = c.s.db.sqlite
        .prepare("SELECT ip FROM audit_logs WHERE action='auth.login' AND result='failure'")
        .all();
      expect(ips).toEqual([{ ip: '10.0.2.1' }]);
      void listAuditByTarget;
    } finally {
      await c.s.stop();
    }
  });
});

describe('인증 경계 사례 [SEC-1~33·37]', () => {
  it('User-Agent가 없는 로그인도 세션이 만들어지고, 세션 활성 여부를 조회할 수 있다', async () => {
    const c = await boot();
    try {
      const a = new Client(c);
      const { secret } = await a.fullLogin();
      const id =
        (await a.req('GET', '/auth/sessions')).json<{ items: { id: string }[] }>().items[0]?.id ??
        '';
      expect(svc?.isSessionActive(id)).toBe(true);
      expect(svc?.isSessionActive('없는-ID')).toBe(false);

      const l = (
        await c.s.app.inject({
          method: 'POST',
          url: '/api/v1/auth/login',
          headers: { host: HOST, origin: ORIGIN, 'x-forwarded-for': '10.20.0.1', 'user-agent': '' },
          payload: { username: 'admin', password: PASSWORD },
        })
      ).json<{ challengeToken: string }>();
      c.clock.advance(30_000);
      const v = await c.s.app.inject({
        method: 'POST',
        url: '/api/v1/auth/totp/verify',
        headers: { host: HOST, origin: ORIGIN, 'x-forwarded-for': '10.20.0.1', 'user-agent': '' },
        payload: { challengeToken: l.challengeToken, code: totpCode(secret, c.clock.now()) },
      });
      expect(v.statusCode).toBe(200);
      const ua = c.s.db.sqlite
        .prepare('SELECT user_agent FROM auth_sessions ORDER BY rowid DESC LIMIT 1')
        .get();
      expect(ua).toEqual({ user_agent: null });

      // 폐기·유휴 만료 뒤에는 비활성
      await a.raw('POST', '/auth/logout');
      expect(svc?.isSessionActive(id)).toBe(false);
    } finally {
      await c.s.stop();
    }
  });

  it('암호 확인 뒤 계정이 사라지거나 비활성이 되면 challenge가 만료로 처리된다', async () => {
    const c = await boot();
    try {
      const a = new Client(c);
      await a.fullLogin();
      c.clock.advance(30_000);
      const sec = c.s.db.sqlite.prepare('SELECT 1').get();
      void sec;
      const b = new Client(c, '10.21.0.1');
      const l = (await b.login()).json<{ challengeToken: string }>();
      c.s.db.sqlite.prepare('UPDATE users SET disabled_at = 1').run();
      const r = await b.req('POST', '/auth/totp/verify', {
        challengeToken: l.challengeToken,
        code: '123456',
      });
      expect(r.json<{ error: { code: string } }>().error.code).toBe('challenge_expired');
      c.s.db.sqlite.prepare('UPDATE users SET disabled_at = NULL').run();

      const d = new Client(c, '10.21.0.2');
      const l2 = (await d.login()).json<{ challengeToken: string }>();
      c.s.db.sqlite.pragma('foreign_keys = OFF');
      c.s.db.sqlite.prepare('DELETE FROM users').run();
      const e = await d.req('POST', '/auth/totp/verify', {
        challengeToken: l2.challengeToken,
        code: '123456',
      });
      expect(e.json<{ error: { code: string } }>().error.code).toBe('challenge_expired');
    } finally {
      await c.s.stop();
    }
    // 등록 전 계정이 사라진 challenge로 enroll
    const c2 = await boot();
    try {
      const d = new Client(c2, '10.21.1.1');
      const l = (await d.login()).json<{ challengeToken: string }>();
      c2.s.db.sqlite.pragma('foreign_keys = OFF');
      c2.s.db.sqlite.prepare('DELETE FROM users').run();
      const e = await d.req('POST', '/auth/totp/enroll', { challengeToken: l.challengeToken });
      expect(e.json<{ error: { code: string } }>().error.code).toBe('challenge_expired');
    } finally {
      await c2.s.stop();
    }
  });

  it('암호 확인 뒤 계정이 잠기면 새 기기의 코드 확인도 거부하고, 기기 쿠키 소지자의 추가 실패는 알림을 반복하지 않는다', async () => {
    const c = await boot();
    try {
      const known = new Client(c, '10.22.0.1');
      await known.fullLogin();
      const device = known.cookies.get('__Host-ds_device') ?? '';
      const b = new Client(c, '10.22.0.2');
      const l = (await b.login()).json<{ challengeToken: string }>();
      for (let i = 0; i < 5; i += 1)
        await new Client(c, `10.22.1.${i}`).login('wrong-password-123');
      const r = await b.req('POST', '/auth/totp/verify', {
        challengeToken: l.challengeToken,
        code: '123456',
      });
      expect(r.statusCode).toBe(401);
      expect(r.json<{ error: { code: string } }>().error.code).toBe('login_failed');

      // 기기 쿠키 소지자는 잠금을 무시하므로 계속 실패해도 잠금 알림은 한 번뿐이다
      const holder = new Client(c, '10.22.2.1');
      holder.cookies.set('__Host-ds_device', device);
      for (let i = 0; i < 6; i += 1) await holder.login('wrong-password-123');
      expect(c.events.filter((e) => e.kind === 'lockout')).toHaveLength(1);
    } finally {
      await c.s.stop();
    }
  });

  it('쿼리 문자열이 있는 요청의 CSRF 거부 감사는 경로만 기록한다', async () => {
    const c = await boot();
    try {
      const a = new Client(c);
      await a.fullLogin();
      const r = await a.req('DELETE', '/auth/sessions?scope=others', undefined, { csrf: null });
      expect(r.statusCode).toBe(403);
      const row = c.s.db.sqlite
        .prepare("SELECT target_id FROM audit_logs WHERE action='request.csrf_denied'")
        .get();
      expect(row).toEqual({ target_id: 'DELETE /api/v1/auth/sessions' });
    } finally {
      await c.s.stop();
    }
  });
});

describe('devserver admin CLI(SEC-1·7) [SEC-1~33·37]', () => {
  function makeIo(inputs: string[]): { io: AdminIo; out: string[]; err: string[] } {
    const out: string[] = [];
    const err: string[] = [];
    const q = [...inputs];
    return {
      out,
      err,
      io: {
        out: (l) => out.push(l),
        err: (l) => err.push(l),
        prompt: async () => q.shift() ?? '',
        promptSecret: async () => q.shift() ?? '',
      },
    };
  }

  it('create는 한 번만 되고, 약한 암호·불일치·잘못된 이름을 거부한다', async () => {
    const c = await boot(false);
    try {
      let t = makeIo(['short', 'short']);
      expect(await runAdminCommand(['create', 'admin'], t.io, c.repo)).toBe(1);
      expect(t.err[0]).toMatch(/12~128/);
      t = makeIo([PASSWORD, 'different-password-1']);
      expect(await runAdminCommand(['create', 'admin'], t.io, c.repo)).toBe(1);
      expect(t.err[0]).toMatch(/일치하지/);
      t = makeIo([PASSWORD, PASSWORD]);
      expect(await runAdminCommand(['create', '!'], t.io, c.repo)).toBe(1);
      t = makeIo(['admin', PASSWORD, PASSWORD]);
      expect(await runAdminCommand(['create'], t.io, c.repo)).toBe(0);
      expect(t.out[0]).toContain('admin');
      t = makeIo(['short', 'short']);
      expect(await runAdminCommand(['reset-password', 'admin'], t.io, c.repo)).toBe(1);
      expect(t.err[0]).toMatch(/12~128/);
      t = makeIo([PASSWORD, PASSWORD]);
      expect(await runAdminCommand(['create', 'second'], t.io, c.repo)).toBe(1);
      expect(t.err[0]).toMatch(/이미/);
      expect(actions(c)).toContain('admin.create:success');
      const row = c.s.db.sqlite
        .prepare("SELECT actor_type FROM audit_logs WHERE action='admin.create'")
        .get();
      expect(row).toEqual({ actor_type: 'system' });
    } finally {
      await c.s.stop();
    }
  });

  it('reset-password·reset-2fa는 모든 세션과 기기 쿠키를 폐기하고, unlock은 잠금을 푼다', async () => {
    const c = await boot();
    try {
      const a = new Client(c);
      const { secret } = await a.fullLogin();
      const device = a.cookies.get('__Host-ds_device') ?? '';

      let t = makeIo(['brand-new-secret-77', 'brand-new-secret-77']);
      expect(await runAdminCommand(['reset-password', 'admin'], t.io, c.repo)).toBe(0);
      expect((await a.req('GET', '/session')).statusCode).toBe(401);
      expect((await new Client(c, '10.1.1.1').login()).statusCode).toBe(401);
      const b = new Client(c, '10.1.1.2');
      expect((await b.login('brand-new-secret-77')).statusCode).toBe(200);
      // 기기 쿠키도 폐기: 잠금 상태에서 예전 기기 쿠키가 통하지 않는다
      for (let i = 0; i < 5; i += 1) await new Client(c, `10.1.2.${i}`).login('wrong-password-123');
      const old = new Client(c, '10.1.3.1');
      old.cookies.set('__Host-ds_device', device);
      expect((await old.login('brand-new-secret-77')).statusCode).toBe(401);

      t = makeIo([]);
      expect(await runAdminCommand(['unlock', 'admin'], t.io, c.repo)).toBe(0);
      expect((await old.login('brand-new-secret-77')).statusCode).toBe(200);

      // reset-2fa: 다음 로그인은 다시 등록 단계
      c.clock.advance(60_000);
      const s2 = new Client(c, '10.1.4.1');
      const l = (await s2.login('brand-new-secret-77')).json<{ next: string }>();
      expect(l.next).toBe('totp');
      expect(await runAdminCommand(['reset-2fa', 'admin'], t.io, c.repo)).toBe(0);
      expect(
        (await new Client(c, '10.1.4.2').login('brand-new-secret-77')).json<{ next: string }>()
          .next,
      ).toBe('totp_enroll');
      expect(c.s.db.sqlite.prepare('SELECT COUNT(*) AS n FROM secret_refs').get()).toEqual({
        n: 0,
      });
      void secret;
      expect(actions(c)).toEqual(
        expect.arrayContaining([
          'admin.reset_password:success',
          'admin.reset_2fa:success',
          'admin.unlock:success',
        ]),
      );
    } finally {
      await c.s.stop();
    }
  });

  it('등록한 계정의 reset-2fa 후에는 totp_enroll로 돌아간다', async () => {
    const c = await boot();
    try {
      const a = new Client(c);
      await a.fullLogin();
      const t = makeIo([]);
      expect(await runAdminCommand(['reset-2fa', 'admin'], t.io, c.repo)).toBe(0);
      expect((await a.req('GET', '/session')).statusCode).toBe(401);
      const l = (await new Client(c, '10.1.5.1').login()).json<{ next: string }>();
      expect(l.next).toBe('totp_enroll');
    } finally {
      await c.s.stop();
    }
  });

  it('없는 사용자·인자 누락·알 수 없는 명령은 오류 코드를 돌려 준다', async () => {
    const c = await boot();
    try {
      const t = makeIo([]);
      expect(await runAdminCommand(['unlock', 'nobody'], t.io, c.repo)).toBe(1);
      expect(await runAdminCommand(['unlock'], t.io, c.repo)).toBe(2);
      expect(await runAdminCommand(['reset-2fa'], t.io, c.repo)).toBe(2);
      expect(await runAdminCommand(['reset-password'], t.io, c.repo)).toBe(2);
      expect(await runAdminCommand(['bogus'], t.io, c.repo)).toBe(2);
      expect(await runAdminCommand([], t.io, c.repo)).toBe(2);
    } finally {
      await c.s.stop();
    }
  });
});
