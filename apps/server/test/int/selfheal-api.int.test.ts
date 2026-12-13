/* eslint-disable @typescript-eslint/no-explicit-any -- 응답 JSON을 느슨하게 읽는 시험 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { LightMyRequestResponse } from 'fastify';
import { describe, expect, it } from 'vitest';
import { FakeClock } from '../../src/adapters/host/clock.js';
import { SequentialIdGen } from '../../src/adapters/host/id-gen.js';
import { FakeNotifier } from '../../src/adapters/host/sd-notify.js';
import { FakeLockProbe } from '../../src/adapters/process/flock.js';
import type { ServerEnv } from '../../src/config/index.js';
import { createAdminAccount } from '../../src/http/auth/account.js';
import { totpCode } from '../../src/http/auth/totp.js';
import { createTicket, getSystemProject, updateProjectStatus } from '../../src/db/repos/index.js';
import { startServer, type RunningServer } from '../../src/main.js';
import { getTestRoot } from '../harness/test-root.js';

// Step 50: 자가 장애 API(12 11.6절) — 목록·상태·확인·등급 변경, DET-1·DET-5 연결.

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

describe('자가 장애 API(12 11.6절)', () => {
  it('목록·상태·확인·등급 변경(재인증)과 API 예외 → 자가 장애 티켓', async () => {
    const root = path.join(getTestRoot().root, `selfheal-api-${++n}`);
    const home = path.join(root, 'home');
    const dataRoot = path.join(root, 'data');
    const sysRepo = path.join(home, 'project', 'dev-agent-claude');
    fs.mkdirSync(sysRepo, { recursive: true });
    execFileSync('git', ['-C', sysRepo, 'init', '-q', '-b', 'main']);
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
    });
    try {
      const repo = { db: s.db.db, clock, ids };
      await createAdminAccount(repo, { username: 'admin', password: PASSWORD });
      const anon = new Client(s);
      expect((await anon.call('GET', '/incidents')).statusCode).toBe(401);
      const c = new Client(s);
      await c.login(clock);
      const sys = getSystemProject(repo)!;
      if (sys.status !== 'active') updateProjectStatus(repo, sys.id, 'active');

      expect((await c.call('GET', '/incidents')).json<any>().items).toEqual([]);
      const st0 = (await c.call('GET', '/self-heal/status')).json<any>();
      expect(st0).toMatchObject({
        enabled: true,
        autoApply: true,
        updater: 'not_installed',
        openByGrade: { critical: 0, high: 0, medium: 0, low: 0 },
        approvalWaiting: 0,
        suppressed24h: 0,
        currentUpdate: null,
      });

      // DET-4(긴급)·DET-1(낮음) 장애를 서버 내부에서 감지시킨다
      const crit = s.selfHeal.service.handle({
        detector: 'DET-4',
        errorClass: 'HealthCheckFailed',
        message: '상태 점검 연속 3회 실패',
        module: 'main',
      }) as any;
      const low = s.selfHeal.service.handle({
        detector: 'DET-1',
        errorClass: 'TypeError',
        message: '통계 실패',
        route: '/api/v1/dashboard',
        source: 'api',
      }) as any;
      expect([crit.outcome, low.outcome]).toEqual(['created', 'created']);

      const list = (await c.call('GET', '/incidents')).json<any>();
      expect(list.items).toHaveLength(2);
      expect(list.items[0]).toMatchObject({
        disposition: 'created',
        ticketKey: expect.stringMatching(/^DEV-/),
      });
      const onlyLow = (
        await c.call('GET', `/incidents?detector=DET-1&disposition=created`)
      ).json<any>();
      expect(onlyLow.items.map((i: any) => i.detector)).toEqual(['DET-1']);
      expect((await c.call('GET', '/incidents?detector=DET-9')).statusCode).toBe(400);
      const page1 = (await c.call('GET', '/incidents?limit=1')).json<any>();
      expect(page1.items).toHaveLength(1);
      expect(page1.nextCursor).toBeTruthy();

      const st = (await c.call('GET', '/self-heal/status')).json<any>();
      expect(st.openByGrade).toMatchObject({ critical: 1, low: 1 });

      // 확인: 긴급만, 낮음은 409, 이미 확인했으면 200
      const lowKey = low.ticketKey as string;
      const critKey = crit.ticketKey as string;
      expect((await c.post(`/tickets/${lowKey}/incident/ack`)).statusCode).toBe(409);
      const ack = await c.post(`/tickets/${critKey}/incident/ack`);
      expect(ack.statusCode, ack.body).toBe(200);
      expect((await c.post(`/tickets/${critKey}/incident/ack`)).statusCode).toBe(200);

      // 등급 변경은 재인증이 필요하다
      const put = (key: string, body: unknown) =>
        c.call('PUT', `/tickets/${key}/incident/grade`, body, { 'idempotency-key': uuid() });
      const noRe = await put(lowKey, { grade: 'high', expectedGrade: 'low' });
      expect(noRe.statusCode).toBe(403);
      expect(noRe.json<any>().error.code).toBe('reauth_required');
      await c.call('POST', '/auth/reauth', {
        password: PASSWORD,
        code: totpCode(c.secret, clock.now() + 30_000),
      });
      expect((await put(lowKey, { grade: 'high' })).statusCode).toBe(400);
      const stale = await put(lowKey, { grade: 'high', expectedGrade: 'medium' });
      expect(stale.statusCode).toBe(409);
      expect(stale.json<any>().error.code).toBe('stale_target');
      const ok = await put(lowKey, { grade: 'high', expectedGrade: 'low' });
      expect(ok.statusCode, ok.body).toBe(200);
      expect(ok.json<any>().grade).toBe('high');
      const stNow = (await c.call('GET', '/self-heal/status')).json<any>();
      expect(stNow.openByGrade).toMatchObject({ critical: 1, high: 1, low: 0 });

      // 자가 장애 티켓이 아니면 not_incident_ticket
      const plain = createTicket(repo, {
        projectId: sys.id,
        type: 'new_dev',
        origin: 'admin',
        title: 'x',
      });
      const notInc = await put(plain.key, { grade: 'high', expectedGrade: 'low' });
      expect(notInc.statusCode).toBe(409);
      expect(notInc.json<any>().error.code).toBe('not_incident_ticket');
      expect((await c.post(`/tickets/${plain.key}/incident/ack`)).statusCode).toBe(409);
    } finally {
      await s.stop();
    }
  });
});
