import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { FakeClock } from '../../src/adapters/host/clock.js';
import { SequentialIdGen } from '../../src/adapters/host/id-gen.js';
import { FakeNotifier } from '../../src/adapters/host/sd-notify.js';
import type { ServerEnv } from '../../src/config/index.js';
import { createUser } from '../../src/db/repos/users.js';
import { openDb } from '../../src/db/client.js';
import { parseWith } from '../../src/http/errors.js';
import { assertIfMatch, setEtag } from '../../src/http/if-match.js';
import {
  buildPage,
  cursorFingerprint,
  decodeCursor,
  parsePageQuery,
} from '../../src/http/pagination.js';
import type { RouteRegistrar } from '../../src/http/app.js';
import { startServer, type RunningServer } from '../../src/main.js';
import type { ProcessSupervisor } from '../../src/lifecycle.js';
import { getTestRoot } from '../harness/test-root.js';

const ORIGIN = 'https://dev.example.test';
let n = 0;

function makeEnv(): ServerEnv {
  const root = path.join(getTestRoot().root, `http-int-${++n}`);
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

const routes: RouteRegistrar = (api, deps) => {
  const user = createUser(deps.repo, { username: 'admin', passwordHash: 'x' });
  api.addHook('onRequest', async (r) => {
    r.userId = user.id;
  });
  api.get('/ping', async () => ({ pong: true }));
  api.get('/boom', async () => {
    throw new Error('내부 비밀 /etc/passwd');
  });
  api.post('/echo', async (r) => parseWith(z.object({ name: z.string().min(1) }), r.body));
  let counter = 0;
  api.post('/make', { config: { idempotent: true } }, async (r, reply) => {
    void r;
    counter += 1;
    return reply.code(201).send({ created: counter });
  });
  api.post('/make-fail', { config: { idempotent: true } }, async () => {
    counter += 1;
    parseWith(z.object({ x: z.string() }), {});
  });
  api.get('/thing', async (_r, reply) => {
    setEtag(reply, 7);
    return { v: 7 };
  });
  api.patch('/thing', async (r) => {
    assertIfMatch(r, 7, { updatedAt: 7 });
    return { ok: true };
  });
  api.get('/list', async (r) => {
    const { limit, cursor } = parsePageQuery(r.query);
    const fp = cursorFingerprint({ list: 'all' });
    const start = cursor ? Number(decodeCursor(cursor, fp).id) : 0;
    const rows = Array.from({ length: 5 }, (_, i) => i + 1).filter((i) => i > start);
    return buildPage(rows.slice(0, limit + 1), limit, fp, (i) => ({ sort: i, id: String(i) }));
  });
};

async function boot(
  extra: Partial<Parameters<typeof startServer>[0]> = {},
): Promise<RunningServer> {
  const clock = new FakeClock();
  return startServer({
    env: makeEnv(),
    port: 0,
    clock,
    ids: new SequentialIdGen(),
    notifier: new FakeNotifier(),
    dbFile: ':memory:',
    watchdogMs: null,
    routes,
    ...extra,
  });
}

const post = { origin: ORIGIN, host: 'dev.example.test' };

describe('HTTP 골격(Step 10) [SEC-1~33]', () => {
  it('127.0.0.1에 바인딩하고 /healthz가 ok를 돌려 준다(실제 소켓)', async () => {
    const s = await boot();
    try {
      expect(s.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      const res = await fetch(`${s.url}/healthz`);
      expect(res.status).toBe(200);
      expect(await res.text()).toBe('ok');
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(res.headers.get('x-content-type-options')).toBe('nosniff');
      expect(res.headers.get('x-request-id')).toMatch(/^[0-9A-Z]{26}$/);
    } finally {
      await s.stop();
    }
  });

  it('보안 헤더·HSTS·요청 ID(클라이언트 값은 무시)', async () => {
    const s = await boot();
    try {
      const r = await s.app.inject({
        url: '/api/v1/ping',
        headers: { host: post.host, 'x-request-id': 'attacker' },
      });
      expect(r.statusCode).toBe(200);
      expect(r.headers['content-security-policy']).toContain("default-src 'self'");
      expect(r.headers['strict-transport-security']).toBe('max-age=31536000');
      expect(r.headers['referrer-policy']).toBe('no-referrer');
      expect(r.headers['cache-control']).toBe('no-store');
      expect(r.headers['access-control-allow-origin']).toBeUndefined();
      expect(r.headers['x-request-id']).not.toBe('attacker');
    } finally {
      await s.stop();
    }
  });

  it('위조 Host는 421, /healthz는 루프백 Host만 추가 허용', async () => {
    const s = await boot();
    try {
      const bad = await s.app.inject({ url: '/api/v1/ping', headers: { host: 'evil.test' } });
      expect(bad.statusCode).toBe(421);
      expect(bad.json().error.code).toBe('host_not_allowed');
      expect(
        (await s.app.inject({ url: '/healthz', headers: { host: '127.0.0.1:8720' } })).statusCode,
      ).toBe(200);
      expect(
        (await s.app.inject({ url: '/healthz', headers: { host: 'evil.test' } })).statusCode,
      ).toBe(421);
      expect(
        (await s.app.inject({ url: '/api/v1/ping', headers: { host: '127.0.0.1' } })).statusCode,
      ).toBe(421);
    } finally {
      await s.stop();
    }
  });

  it('쓰기 요청은 Origin이 다르거나 없으면 403 csrf_failed', async () => {
    const s = await boot();
    try {
      const h = { host: post.host, 'content-type': 'application/json' };
      for (const origin of [undefined, 'https://evil.test', 'http://dev.example.test']) {
        const r = await s.app.inject({
          method: 'POST',
          url: '/api/v1/echo',
          headers: origin ? { ...h, origin } : h,
          payload: { name: 'a' },
        });
        expect(r.statusCode).toBe(403);
        expect(r.json().error.code).toBe('csrf_failed');
      }
      const ok = await s.app.inject({
        method: 'POST',
        url: '/api/v1/echo',
        headers: { ...h, origin: ORIGIN },
        payload: { name: 'a' },
      });
      expect(ok.statusCode).toBe(200);
    } finally {
      await s.stop();
    }
  });

  it('오류 형식: requestId 일치, 검증·JSON·크기·404·500', async () => {
    const s = await boot();
    try {
      const h = { ...post, 'content-type': 'application/json' };
      const v = await s.app.inject({
        method: 'POST',
        url: '/api/v1/echo',
        headers: h,
        payload: { name: '' },
      });
      expect(v.statusCode).toBe(400);
      const body = v.json();
      expect(body.error).toMatchObject({ code: 'validation_failed', current: null });
      expect(body.error.requestId).toBe(v.headers['x-request-id']);
      expect(body.error.details[0].path).toBe('name');

      const bad = await s.app.inject({
        method: 'POST',
        url: '/api/v1/echo',
        headers: h,
        payload: '{x',
      });
      expect(bad.json().error.code).toBe('validation_failed');

      const big = await s.app.inject({
        method: 'POST',
        url: '/api/v1/echo',
        headers: h,
        payload: JSON.stringify({ name: 'a'.repeat(1024 * 1024 + 10) }),
      });
      expect(big.statusCode).toBe(413);
      expect(big.json().error.code).toBe('payload_too_large');

      const nf = await s.app.inject({ url: '/api/v1/nothing', headers: { host: post.host } });
      expect(nf.statusCode).toBe(404);
      expect(nf.json().error.code).toBe('not_found');

      const boom = await s.app.inject({ url: '/api/v1/boom', headers: { host: post.host } });
      expect(boom.statusCode).toBe(500);
      expect(JSON.stringify(boom.json())).not.toContain('/etc/passwd');
      expect(boom.json().error.code).toBe('internal_error');
    } finally {
      await s.stop();
    }
  });

  it('커서 페이지네이션과 If-Match(428·412·통과)', async () => {
    const s = await boot();
    try {
      const get = async (q: string) =>
        (await s.app.inject({ url: `/api/v1/list${q}`, headers: { host: post.host } })).json();
      const p1 = await get('?limit=2');
      expect(p1.items).toEqual([1, 2]);
      const p2 = await get(`?limit=2&cursor=${p1.nextCursor}`);
      expect(p2.items).toEqual([3, 4]);
      const p3 = await get(`?limit=2&cursor=${p2.nextCursor}`);
      expect(p3).toEqual({ items: [5], nextCursor: null });
      const r400 = await s.app.inject({
        url: '/api/v1/list?limit=999',
        headers: { host: post.host },
      });
      expect(r400.statusCode).toBe(400);

      const g = await s.app.inject({ url: '/api/v1/thing', headers: { host: post.host } });
      expect(g.headers.etag).toBe('"7"');
      const patch = (ifMatch?: string) =>
        s.app.inject({
          method: 'PATCH',
          url: '/api/v1/thing',
          headers: ifMatch ? { ...post, 'if-match': ifMatch } : post,
        });
      expect((await patch()).statusCode).toBe(428);
      const stale = await patch('"6"');
      expect(stale.statusCode).toBe(412);
      expect(stale.json().error).toMatchObject({
        code: 'version_conflict',
        current: { updatedAt: 7 },
      });
      expect((await patch('"7"')).statusCode).toBe(200);
    } finally {
      await s.stop();
    }
  });

  it('멱등 요청: 재요청은 같은 응답(재실행 없음), 다른 본문은 422, 4xx는 저장 안 함, 키 필수', async () => {
    const s = await boot();
    try {
      const send = (key: string | undefined, url: string, payload: unknown = { a: 1 }) =>
        s.app.inject({
          method: 'POST',
          url,
          headers: key ? { ...post, 'idempotency-key': key } : post,
          payload: payload as object,
        });
      const k1 = '3f0c5a1e-1b2c-4d3e-8f90-a1b2c3d4e5f6';
      expect((await send(undefined, '/api/v1/make')).statusCode).toBe(400);
      expect((await send('not-a-uuid', '/api/v1/make')).statusCode).toBe(400);
      const first = await send(k1, '/api/v1/make');
      expect(first.statusCode).toBe(201);
      expect(first.json()).toEqual({ created: 1 });
      const again = await send(k1, '/api/v1/make');
      expect(again.statusCode).toBe(201);
      expect(again.json()).toEqual({ created: 1 });
      expect(again.headers['idempotent-replayed']).toBe('true');
      expect(first.headers['idempotent-replayed']).toBeUndefined();
      const mismatch = await send(k1, '/api/v1/make', { a: 2 });
      expect(mismatch.statusCode).toBe(422);
      expect(mismatch.json().error.code).toBe('idempotency_mismatch');

      const k2 = '4f0c5a1e-1b2c-4d3e-8f90-a1b2c3d4e5f6';
      expect((await send(k2, '/api/v1/make-fail')).statusCode).toBe(400);
      expect((await send(k2, '/api/v1/make-fail')).statusCode).toBe(400); // 저장되지 않아 다시 실행
      expect(again.headers['idempotent-replayed']).toBe('true');
      expect(s.db.sqlite.prepare('SELECT count(*) c FROM idempotency_keys').get()).toEqual({
        c: 1,
      });
    } finally {
      await s.stop();
    }
  });

  it('처리 중인 같은 키는 409 idempotency_in_progress', async () => {
    const s = await boot();
    try {
      const user = s.db.sqlite.prepare('SELECT id FROM users').get() as { id: string };
      const key = '5f0c5a1e-1b2c-4d3e-8f90-a1b2c3d4e5f6';
      // 첫 요청이 처리 중인 상태를 직접 만든다.
      const { bodyHash } = await import('../../src/http/idempotency.js');
      s.db.sqlite
        .prepare(
          'INSERT INTO idempotency_keys (user_id,key,method,path,body_hash,created_at) VALUES (?,?,?,?,?,?)',
        )
        .run(user.id, key, 'POST', '/api/v1/make', bodyHash({ a: 1 }), new FakeClock().now());
      const r = await s.app.inject({
        method: 'POST',
        url: '/api/v1/make',
        headers: { ...post, 'idempotency-key': key },
        payload: { a: 1 },
      });
      expect(r.statusCode).toBe(409);
      expect(r.json().error.code).toBe('idempotency_in_progress');
    } finally {
      await s.stop();
    }
  });

  it('/healthz는 DB가 닫히면 503이고 본문에 상세가 없다', async () => {
    const s = await boot();
    s.db.sqlite.close();
    const r = await s.app.inject({ url: '/healthz', headers: { host: '127.0.0.1' } });
    expect(r.statusCode).toBe(503);
    expect(r.body).toBe('unavailable');
    await s.app.close();
  });

  it('기동: 복구 → READY=1 → 배정 시작 순서, 종료: 배정 중단 → SIGTERM → 20초 후 SIGKILL → 기록', async () => {
    const order: string[] = [];
    let idleResolve: () => void = () => {};
    const supervisor: ProcessSupervisor = {
      recover: async () => void order.push('recover'),
      startAssigning: () => void order.push('start'),
      stopAssigning: () => void order.push('stopAssigning'),
      signalAll: (sig) => void order.push(sig),
      whenIdle: () => new Promise<void>((r) => (idleResolve = r)),
      recordInterrupted: async () => void order.push('record'),
    };
    const notifier = new FakeNotifier();
    const clock = new FakeClock();
    const s = await boot({ supervisor, notifier, clock });
    expect(order).toEqual(['recover', 'start']);
    expect(notifier.flat[0]).toBe('READY=1');

    const stopping = s.stop('SIGTERM');
    await clock.advanceAsync(0);
    await clock.advanceAsync(19_000);
    expect(order).not.toContain('SIGKILL');
    await clock.advanceAsync(1_000);
    await stopping;
    expect(order).toEqual(['recover', 'start', 'stopAssigning', 'SIGTERM', 'SIGKILL', 'record']);
    expect(notifier.flat).toContain('STOPPING=1');
    idleResolve();
  });

  it('20초 안에 프로세스가 끝나면 SIGKILL을 보내지 않고, stop은 여러 번 불러도 한 번만 실행', async () => {
    const order: string[] = [];
    const supervisor: ProcessSupervisor = {
      recover: async () => {},
      startAssigning: () => {},
      stopAssigning: () => void order.push('stopAssigning'),
      signalAll: (sig) => void order.push(sig),
      whenIdle: async () => {},
      recordInterrupted: async () => void order.push('record'),
    };
    const s = await boot({ supervisor });
    await Promise.all([s.stop(), s.stop()]);
    expect(order).toEqual(['stopAssigning', 'SIGTERM', 'record']);
  });

  it('복구 단계가 실패하면 기동을 중단한다(listen 안 함)', async () => {
    const supervisor: ProcessSupervisor = {
      recover: async () => {
        throw new Error('복구 실패');
      },
      startAssigning: () => {},
      stopAssigning: () => {},
      signalAll: () => {},
      whenIdle: async () => {},
      recordInterrupted: async () => {},
    };
    await expect(boot({ supervisor })).rejects.toThrow('복구 실패');
  });

  it('watchdog: 건강할 때 주기마다 WATCHDOG=1을 통지한다', async () => {
    const notifier = new FakeNotifier();
    const clock = new FakeClock();
    const s = await boot({ notifier, clock, watchdogMs: 20_000 });
    await clock.advanceAsync(20_000);
    await clock.advanceAsync(20_000);
    expect(notifier.flat.filter((x) => x === 'WATCHDOG=1')).toHaveLength(2);
    await s.stop();
  });

  it('마이그레이션 전 백업: 기존 DB에 미적용 마이그레이션이 있으면 backups/에 보관', async () => {
    const env = makeEnv();
    const dbFile = path.join(env.DATA_ROOT, 'db', 'devserver.sqlite');
    const first = await boot({ env, dbFile });
    // 마지막 마이그레이션 기록을 지워 "미적용"을 흉내 낸다.
    first.db.sqlite
      .prepare(
        'DELETE FROM __drizzle_migrations WHERE created_at = (SELECT max(created_at) FROM __drizzle_migrations)',
      )
      .run();
    await first.stop();
    const probe = openDb({ file: dbFile });
    probe.close();
    // 마지막 마이그레이션은 테이블 재작성이라 재적용이 실패할 수 있으므로 백업 시도 여부만 본다.
    await boot({ env, dbFile }).then(
      (s) => s.stop(),
      () => undefined,
    );
    const fs = await import('node:fs');
    expect(
      fs.readdirSync(path.join(env.DATA_ROOT, 'backups')).some((f) => f.startsWith('pre-migrate-')),
    ).toBe(true);
  });
});
