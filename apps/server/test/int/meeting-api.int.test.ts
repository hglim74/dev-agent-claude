/* eslint-disable @typescript-eslint/no-explicit-any -- 응답 JSON을 느슨하게 읽는 시험 */
import http from 'node:http';
import path from 'node:path';
import type { LightMyRequestResponse } from 'fastify';
import { describe, expect, it } from 'vitest';
import { FakeClock } from '../../src/adapters/host/clock.js';
import { SequentialIdGen } from '../../src/adapters/host/id-gen.js';
import { FakeNotifier } from '../../src/adapters/host/sd-notify.js';
import type { AiAdapter } from '../../src/adapters/ai/claude-adapter.js';
import type { ServerEnv } from '../../src/config/index.js';
import {
  createMeetingSummary,
  createProject,
  proposeActionItems,
  updateProjectStatus,
} from '../../src/db/repos/index.js';
import { createAdminAccount } from '../../src/http/auth/account.js';
import { totpCode } from '../../src/http/auth/totp.js';
import { startServer, type RunningServer } from '../../src/main.js';
import { getTestRoot } from '../harness/test-root.js';

// DEV-34: 미팅 API(12 미팅·23) — 정상·401·403·404·검증 오류와 SSE 새 메시지 이벤트.

const ORIGIN = 'https://dev.example.test';
const HOST = 'dev.example.test';
const PASSWORD = 'correct-horse-staple-9';
let n = 0;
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
    if (this.csrf && !('x-csrf-token' in headers)) headers['x-csrf-token'] = this.csrf;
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
  post(url: string, payload?: unknown, h: Record<string, string> = {}) {
    return this.call('POST', url, payload, { 'idempotency-key': uuid(), ...h });
  }
  async login(clock: FakeClock): Promise<void> {
    const l = (
      await this.call('POST', '/auth/login', { username: 'admin', password: PASSWORD })
    ).json<{ challengeToken: string }>();
    const secret = (
      await this.call('POST', '/auth/totp/enroll', { challengeToken: l.challengeToken })
    ).json<{ secret: string }>().secret;
    const v = await this.call('POST', '/auth/totp/verify', {
      challengeToken: l.challengeToken,
      code: totpCode(secret, clock.now()),
    });
    this.csrf = v.json<{ csrfToken: string }>().csrfToken;
  }
}

async function boot(port = 0) {
  const root = path.join(getTestRoot().root, `meeting-api-${++n}`);
  const env: ServerEnv = {
    PORT: 20001,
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
  const clock = new FakeClock(Date.now());
  const ids = new SequentialIdGen();
  // 응답 생성은 이 시험의 대상이 아니므로 AI 호출은 실패하게 둔다(발언 저장·run 등록만 확인).
  const ai: AiAdapter = { run: () => Promise.reject(new Error('시험에서 AI 호출 안 함')) };
  const s = await startServer({
    env,
    port,
    clock,
    ids,
    notifier: new FakeNotifier(),
    dbFile: ':memory:',
    watchdogMs: null,
    masterKey: Buffer.alloc(32, 9),
    milestone: 'M4',
    ai,
  });
  const repo = { db: s.db.db, clock, ids };
  await createAdminAccount(repo, { username: 'admin', password: PASSWORD });
  const mk = (slug: string, status: 'active' | 'setup' = 'active') => {
    const p = createProject(repo, {
      slug,
      ticketPrefix: slug.toUpperCase(),
      name: slug,
      stack: 'node',
      folderPath: `/work/${slug}`,
      createdVia: 'onboarding',
    });
    if (status !== 'setup') updateProjectStatus(repo, p.id, status);
    return p;
  };
  const c = new Client(s);
  await c.login(clock);
  return { s, clock, repo, c, mk };
}

describe('미팅 API', () => {
  it('방 생성·목록·조회·발언·정리·항목 확정/제외와 404·검증 오류', async () => {
    const { s, repo, c, mk } = await boot();
    try {
      const p = mk('alpha');
      const other = mk('beta');
      const base = `/projects/${p.slug}/meetings`;

      const created = await c.post(base, { title: '결제 회의', agenda: '의제' });
      expect(created.statusCode).toBe(201);
      const room = created.json<any>();
      expect(room.key).toMatch(/-M1$/);

      const list = (await c.call('GET', base)).json<any>();
      expect(list.items.map((r: any) => r.id)).toEqual([room.id]);
      expect(list.limits.openRooms.count).toBe(1);

      // 키·ID 모두로 조회, 다른 프로젝트에서는 404
      expect((await c.call('GET', `${base}/${room.key}`)).statusCode).toBe(200);
      expect((await c.call('GET', `${base}/${room.id}`)).statusCode).toBe(200);
      expect((await c.call('GET', `/projects/${other.slug}/meetings/${room.key}`)).statusCode).toBe(
        404,
      );
      expect((await c.call('GET', `${base}/NOPE-M9`)).statusCode).toBe(404);
      expect((await c.call('GET', `/projects/nope/meetings`)).statusCode).toBe(404);

      // 발언: 검증 오류·정상
      const bad = await c.post(`${base}/${room.key}/messages`, { body: '' });
      expect(bad.statusCode).toBe(400);
      expect(bad.json<any>().error.code).toBe('validation_failed');
      const sent = await c.post(`${base}/${room.key}/messages`, { body: '결제 흐름을 정하자' });
      expect(sent.statusCode).toBe(201);
      expect(sent.json<any>().message.speaker).toBe('admin');
      const msgs = (await c.call('GET', `${base}/${room.key}/messages?order=asc`)).json<any>();
      expect(msgs.items[0].body).toBe('결제 흐름을 정하자');
      const one = await c.call('GET', `${base}/${room.key}/messages/${msgs.items[0].id}`);
      expect(one.statusCode).toBe(200);
      expect((await c.call('GET', `${base}/${room.key}/messages/nope`)).statusCode).toBe(404);
      expect((await c.call('GET', `${base}/${room.key}/messages?limit=0`)).statusCode).toBe(400);
      expect((await c.call('GET', `${base}/${room.key}/messages?cursor=!!`)).statusCode).toBe(400);

      // action item: 승인(생성)·재승인(already_linked)·제외·복원·없는 항목 404
      const summary = createMeetingSummary(repo, {
        roomId: room.id,
        decisions: [],
        openIssues: [],
        coveredSeq: 1,
      });
      const items = proposeActionItems(repo, {
        summaryId: summary.id,
        items: [
          { title: '결제 오류 수정', description: '설명', suggestedType: 'issue' },
          { title: '환불 화면', description: '환불', suggestedType: null },
        ],
      });
      const approve = `${base}/${room.key}/items/approve`;
      expect((await c.post(approve, { items: [] })).statusCode).toBe(400);
      expect((await c.post(approve, { items: [{ itemId: 'nope' }] })).statusCode).toBe(404);
      const ok = await c.post(approve, { items: [{ itemId: items[0]!.id }] });
      expect(ok.statusCode).toBe(200);
      const okBody = ok.json<any>();
      expect(okBody.results[0].result).toBe('created');
      expect(okBody.results[0].ticket.key).toBeTruthy();
      expect(okBody.createdCount).toBe(1);
      const again = (await c.post(approve, { items: [{ itemId: items[0]!.id }] })).json<any>();
      expect(again.results[0].result).toBe('already_linked');
      const invalid = (
        await c.post(approve, { items: [{ itemId: items[1]!.id, title: '' }] })
      ).json<any>();
      expect(invalid.results[0].result).toBe('invalid');

      const dismissed = await c.post(`${base}/${room.key}/items/${items[1]!.id}/dismiss`);
      expect(dismissed.statusCode).toBe(200);
      expect(dismissed.json<any>().state).toBe('dismissed');
      expect(
        (await c.post(approve, { items: [{ itemId: items[1]!.id }] })).json<any>().results[0]
          .result,
      ).toBe('not_candidate');
      const restored = await c.post(`${base}/${room.key}/items/${items[1]!.id}/restore`);
      expect(restored.json<any>().state).toBe('candidate');
      // 연결된 항목은 제외할 수 없다(409)
      const linked = await c.post(`${base}/${room.key}/items/${items[0]!.id}/dismiss`);
      expect(linked.statusCode).toBe(409);
      expect(linked.json<any>().error.code).toBe('meeting_item_linked');
      expect((await c.post(`${base}/${room.key}/items/nope/dismiss`)).statusCode).toBe(404);
      expect((await c.call('GET', `${base}/${room.key}/items/${items[0]!.id}`)).statusCode).toBe(
        200,
      );

      // 정리: 발언이 있으면 202
      const sum = await c.post(`${base}/${room.key}/summaries`);
      expect([202, 409]).toContain(sum.statusCode);

      // 활성이 아닌 프로젝트에서는 만들 수 없다
      const setup = mk('gamma', 'setup');
      const na = await c.post(`/projects/${setup.slug}/meetings`, {});
      expect(na.statusCode).toBe(409);
    } finally {
      await s.stop();
    }
  });

  it('인증 없이 401, CSRF 없이 403', async () => {
    const { s, c, mk } = await boot();
    try {
      const p = mk('alpha');
      const base = `/projects/${p.slug}/meetings`;
      const anon = new Client(s);
      expect((await anon.call('GET', base)).statusCode).toBe(401);
      expect((await anon.post(base, { title: 'x' })).statusCode).toBe(401);
      const noCsrf = await c.post(base, { title: 'x' }, { 'x-csrf-token': '' });
      expect(noCsrf.statusCode).toBe(403);
      expect(noCsrf.json<any>().error.code).toBe('csrf_failed');
      // Idempotency-Key 없이 생성하면 거부
      const noKey = await c.call('POST', base, { title: 'x' });
      expect(noKey.statusCode).toBe(400);
    } finally {
      await s.stop();
    }
  });

  it('SSE로 새 발언 이벤트가 meetingId 필터로 흐른다', async () => {
    const { s, c, mk } = await boot(20021);
    try {
      const p = mk('alpha');
      const base = `/projects/${p.slug}/meetings`;
      const room = (await c.post(base, { title: 'a' })).json<any>();
      const room2 = (await c.post(base, { title: 'b' })).json<any>();
      const cookie = [...c.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
      let buf = '';
      const req = http.get(
        {
          host: '127.0.0.1',
          port: s.port,
          path: `/api/v1/events?meetingId=${room.id}`,
          headers: {
            host: HOST,
            cookie,
            accept: 'text/event-stream',
            'x-forwarded-for': '10.0.0.1',
          },
        },
        (res) => {
          res.setEncoding('utf8');
          res.on('data', (d: string) => (buf += d));
        },
      );
      req.on('error', () => undefined);
      try {
        await vi_waitFor(() => buf.includes(':') || buf.length > 0);
        await c.post(`${base}/${room2.key}/messages`, { body: '다른 방 발언' });
        await c.post(`${base}/${room.key}/messages`, { body: '이 방 발언' });
        await vi_waitFor(() => buf.includes('meeting.message.created'));
        expect(buf).toContain('이 방 발언');
        expect(buf).not.toContain('다른 방 발언');
      } finally {
        req.destroy();
      }
    } finally {
      await s.stop();
    }
  });
});

async function vi_waitFor(cond: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('조건을 기다리다 시간 초과');
    await new Promise((r) => setTimeout(r, 25));
  }
}
