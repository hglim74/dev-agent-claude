/* eslint-disable @typescript-eslint/no-explicit-any -- 응답 JSON을 느슨하게 읽는 시험 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { LightMyRequestResponse } from 'fastify';
import { describe, expect, it } from 'vitest';
import { FakeClock } from '../../src/adapters/host/clock.js';
import { FsDeleter } from '../../src/adapters/host/delete.js';
import { FakeDiskProbe } from '../../src/adapters/host/disk-probe.js';
import { SequentialIdGen } from '../../src/adapters/host/id-gen.js';
import { FakeRootdClient } from '../../src/adapters/host/rootd-client.js';
import { FakeNotifier } from '../../src/adapters/host/sd-notify.js';
import { FakeLockProbe } from '../../src/adapters/process/flock.js';
import { FakeOpenPaths } from '../../src/cleanup/proc-open.js';
import { GB, MS_DAY } from '../../src/cleanup/types.js';
import type { ServerEnv } from '../../src/config/index.js';
import { createAdminAccount } from '../../src/http/auth/account.js';
import { totpCode } from '../../src/http/auth/totp.js';
import { startServer, type RunningServer } from '../../src/main.js';
import { getTestRoot } from '../harness/test-root.js';

// Step 29: 디스크 정리 API(12 11.5절) — 권한(관리자·재인증)·응답 형식·409 코드.

const ORIGIN = 'https://dev.example.test';
const HOST = 'dev.example.test';
const PASSWORD = 'correct-horse-staple-9';
let n = 0;
let keyN = 0;
const uuid = (): string => `00000000-0000-4000-8000-${String(++keyN).padStart(12, '0')}`;

class Client {
  cookies = new Map<string, string>();
  csrf = '';
  secret = '';
  constructor(private readonly s: RunningServer) {}
  async call(
    method: string,
    url: string,
    payload?: unknown,
    h: Record<string, string> = {},
  ): Promise<LightMyRequestResponse> {
    const headers: Record<string, string> = {
      host: HOST,
      'x-forwarded-for': '10.0.0.1',
      'user-agent': 'vitest',
      ...h,
    };
    if (this.cookies.size > 0)
      headers.cookie = [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
    if (method !== 'GET') headers.origin = ORIGIN;
    if (this.csrf) headers['x-csrf-token'] = this.csrf;
    const res = await this.s.app.inject({
      method: method as 'GET',
      url: `/api/v1${url}`,
      headers,
      payload: payload as object | undefined,
    });
    const raw = res.headers['set-cookie'];
    for (const ck of Array.isArray(raw) ? raw : raw ? [raw] : []) {
      const [pair = ''] = ck.split(';');
      const i = pair.indexOf('=');
      this.cookies.set(pair.slice(0, i), pair.slice(i + 1));
    }
    return res;
  }
  post(url: string, payload?: unknown) {
    return this.call('POST', url, payload, { 'idempotency-key': uuid() });
  }
  async login(clock: FakeClock): Promise<void> {
    const l = (
      await this.call('POST', '/auth/login', { username: 'admin', password: PASSWORD })
    ).json<{ challengeToken: string }>();
    this.secret = (
      await this.call('POST', '/auth/totp/enroll', { challengeToken: l.challengeToken })
    ).json<{ secret: string }>().secret;
    const v = await this.call('POST', '/auth/totp/verify', {
      challengeToken: l.challengeToken,
      code: totpCode(this.secret, clock.now()),
    });
    this.csrf = v.json<{ csrfToken: string }>().csrfToken;
  }
}

describe('디스크 정리 API(12 11.5절)', () => {
  it('상태·미리보기·지금 정리·후보·승인(재인증)·이력', async () => {
    const root = path.join(getTestRoot().root, `cleanup-api-${++n}`);
    const home = path.join(root, 'home');
    const dataRoot = path.join(root, 'data');
    const sysRepo = path.join(home, 'project', 'dev-agent-claude');
    fs.mkdirSync(sysRepo, { recursive: true });
    execFileSync('git', ['-C', sysRepo, 'init', '-q', '-b', 'main']);
    fs.writeFileSync(path.join(root, 'mountinfo'), '1 0 0:1 / / rw - ext4 /dev/x rw\n');
    const env: ServerEnv = {
      PORT: 8721,
      DATA_ROOT: dataRoot,
      PUBLIC_ORIGIN: ORIGIN,
      CLIENT_IP_HEADER: 'x-forwarded-for',
      LOG_LEVEL: 'info',
      SESSION_SECRET: Buffer.alloc(32, 7).toString('base64'),
      VAPID_PUBLIC_KEY: 'pub',
      VAPID_PRIVATE_KEY: 'priv',
      VAPID_SUBJECT: 'mailto:a@b.test',
      SYSTEM_REPO_PATH: sysRepo,
    };
    const clock = new FakeClock(Date.now());
    const ids = new SequentialIdGen();
    const disk = new FakeDiskProbe(1 * GB);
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
      lockProbe: new FakeLockProbe(),
      homeDir: home,
      releaseDir: path.join(home, 'apps', 'devserver'),
      cleanup: {
        env: {
          tmpDirs: [path.join(root, 'tmp')],
          mountinfoPath: path.join(root, 'mountinfo'),
          procRoot: path.join(root, 'proc'),
          hostRoots: [],
          reserveBytes: 1024,
        },
        disk,
        deleter: new FsDeleter(),
        rootd: new FakeRootdClient(),
        openPaths: new FakeOpenPaths(),
      },
    });
    try {
      const repo = { db: s.db.db, clock, ids };
      // 인증 전에는 거부
      await createAdminAccount(repo, { username: 'admin', password: PASSWORD });
      const anon = new Client(s);
      expect((await anon.call('GET', '/cleanup/status')).statusCode).toBe(401);
      const c = new Client(s);
      await c.login(clock);

      const big = path.join(home, 'Videos', 'movie.bin');
      fs.mkdirSync(path.dirname(big), { recursive: true });
      fs.writeFileSync(big, '');
      fs.truncateSync(big, 5 * GB);
      const old = new Date(clock.now() - 120 * MS_DAY);
      fs.utimesSync(big, old, old);

      const st = (await c.call('GET', '/cleanup/status')).json<any>();
      expect(st).toMatchObject({
        startGb: 15,
        targetGb: 20,
        autoDelete: true,
        currentRun: null,
        lastRun: null,
        rootd: 'ok',
        candidates: { count: 0 },
      });
      expect(st.freeGb).toBe(1);

      const pv = await c.call('GET', '/cleanup/preview');
      expect(pv.statusCode).toBe(200);
      expect(Array.isArray(pv.json<any>().items)).toBe(true);

      const empty = (await c.call('GET', '/cleanup/candidates')).json<any>();
      expect(empty).toMatchObject({ runId: null, items: [] });

      const started = await c.post('/cleanup/runs', {});
      expect(started.statusCode, started.body).toBe(202);
      const { cleanupRunId } = started.json<{ cleanupRunId: string }>();
      await s.cleanup.waitIdle();
      expect(fs.existsSync(big)).toBe(true);

      const cands = (await c.call('GET', '/cleanup/candidates')).json<any>();
      expect(cands.runId).toBe(cleanupRunId);
      expect(cands.expiresAt - cands.scannedAt).toBe(24 * 3_600_000);
      const item = cands.items.find((i: any) => i.path === big);
      expect(item).toMatchObject({ rule: 'large_file', state: 'candidate', removable: true });
      expect(item.impact).toContain('되돌릴 수 없습니다');

      // 재인증 없이는 승인할 수 없다
      const body = {
        runId: cands.runId,
        items: [
          {
            id: item.id,
            sizeBytes: item.sizeBytes,
            modifiedAt: item.modifiedAt,
            inode: item.inode,
          },
        ],
      };
      const noRe = await c.post('/cleanup/candidates/approve', body);
      expect(noRe.statusCode).toBe(403);
      expect(noRe.json<any>().error.code).toBe('reauth_required');
      expect(fs.existsSync(big)).toBe(true);

      await c.call('POST', '/auth/reauth', {
        password: PASSWORD,
        code: totpCode(c.secret, clock.now() + 30_000),
      });
      // 본문 검증
      const bad = await c.post('/cleanup/candidates/approve', { runId: cands.runId, items: [] });
      expect(bad.statusCode).toBe(400);
      // 값이 다르면 409 stale_target + details
      const stale = await c.post('/cleanup/candidates/approve', {
        ...body,
        items: [{ ...body.items[0], sizeBytes: 1 }],
      });
      expect(stale.statusCode).toBe(409);
      expect(stale.json<any>().error).toMatchObject({ code: 'stale_target', current: null });
      expect(stale.json<any>().error.details[0].path).toBe(big);

      const ok = await c.post('/cleanup/candidates/approve', body);
      expect(ok.statusCode, ok.body).toBe(202);
      expect(ok.json<any>().itemIds).toEqual([item.id]);
      await s.cleanup.waitIdle();
      expect(fs.existsSync(big)).toBe(false);

      // 이력
      const runs = (await c.call('GET', '/cleanup/runs?limit=1')).json<any>();
      expect(runs.items).toHaveLength(1);
      expect(runs.nextCursor).not.toBeNull();
      const page2 = (
        await c.call('GET', `/cleanup/runs?limit=1&cursor=${runs.nextCursor}`)
      ).json<any>();
      expect(page2.items[0].id).not.toBe(runs.items[0].id);
      const items = (
        await c.call('GET', `/cleanup/runs/${cleanupRunId}/items?state=candidate&limit=1`)
      ).json<any>();
      expect(items.items.length).toBeLessThanOrEqual(1);
      const all = (await c.call('GET', `/cleanup/runs/${cleanupRunId}/items`)).json<any>();
      expect(all.items.length).toBeGreaterThan(0);
      expect((await c.call('GET', '/cleanup/runs/nope/items')).statusCode).toBe(404);
      expect(
        (await c.call('GET', `/cleanup/runs/${cleanupRunId}/items?state=weird`)).statusCode,
      ).toBe(400);

      // 승인 후 같은 항목 다시 승인: 이미 처리됨(같은 회차는 이제 최신 스캔이 아닐 수 있어 만료/처리됨 중 하나)
      const again = await c.post('/cleanup/candidates/approve', body);
      expect(again.statusCode).toBe(409);

      // 회차 진행 중 "지금 정리" → 409 cleanup_running
      const first = await c.post('/cleanup/runs', {});
      expect(first.statusCode).toBe(202);
      const dup = await c.post('/cleanup/runs', {});
      expect(dup.statusCode).toBe(409);
      expect(dup.json<any>().error.code).toBe('cleanup_running');
      await s.cleanup.waitIdle();
    } finally {
      await s.stop();
    }
  });
});
