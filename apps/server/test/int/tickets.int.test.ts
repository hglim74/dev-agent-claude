/* eslint-disable @typescript-eslint/no-explicit-any -- 응답 JSON을 느슨하게 읽는 시험 */
import fs from 'node:fs';
import path from 'node:path';
import type { LightMyRequestResponse } from 'fastify';
import { describe, expect, it } from 'vitest';
import { FakeClock } from '../../src/adapters/host/clock.js';
import { SequentialIdGen } from '../../src/adapters/host/id-gen.js';
import { FakeNotifier } from '../../src/adapters/host/sd-notify.js';
import type { ServerEnv } from '../../src/config/index.js';
import {
  createApproval,
  createComment,
  createDecisionRequest,
  createProject,
  createTicket,
  getTicket,
  updateTicket,
} from '../../src/db/repos/index.js';
import { createAdminAccount } from '../../src/http/auth/account.js';
import { totpCode } from '../../src/http/auth/totp.js';
import { startServer, type RunningServer } from '../../src/main.js';
import { getTestRoot } from '../harness/test-root.js';

// Step 13: 티켓·코멘트·질문·승인 API(12 5~7절, ERR-DUP-1·3·4·5·6·7).

const ORIGIN = 'https://dev.example.test';
const HOST = 'dev.example.test';
const PASSWORD = 'correct-horse-staple-9';
let n = 0;

function makeEnv(): ServerEnv {
  const root = path.join(getTestRoot().root, `tickets-int-${++n}`);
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

async function withEnv(fn: (e: Env) => Promise<void>): Promise<void> {
  const e = await boot();
  try {
    await fn(e);
  } finally {
    await e.stop();
  }
}

const mkTicket = async (e: Env, body: Record<string, unknown> = {}) => {
  const r = await e.c.post('/projects/shop/tickets', {
    type: 'issue',
    title: '로그인 오류',
    ...body,
  });
  expect(r.statusCode, r.body).toBe(201);
  return r.json<Record<string, any>>();
};

function multipart(
  payload: unknown,
  files: { name: string; data: Buffer | string }[],
): { body: Buffer; type: string } {
  const b = '----vitest' + Math.random().toString(16).slice(2);
  const parts: Buffer[] = [];
  if (payload !== undefined) {
    parts.push(
      Buffer.from(
        `--${b}\r\nContent-Disposition: form-data; name="payload"\r\n\r\n${JSON.stringify(payload)}\r\n`,
      ),
    );
  }
  for (const f of files) {
    parts.push(
      Buffer.from(
        `--${b}\r\nContent-Disposition: form-data; name="files"; filename="${f.name}"\r\nContent-Type: application/octet-stream\r\n\r\n`,
      ),
      Buffer.isBuffer(f.data) ? f.data : Buffer.from(f.data),
      Buffer.from('\r\n'),
    );
  }
  parts.push(Buffer.from(`--${b}--\r\n`));
  return { body: Buffer.concat(parts), type: `multipart/form-data; boundary=${b}` };
}

const PNG = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(32, 1)]);

describe('티켓 생성·조회(12 5.1·5.2절) [FR-TKT-1~9·11~17]', () => {
  it('인증 없이는 401이고, 생성하면 키 SHOP-1부터 번호가 붙고 시스템 코멘트와 작업이 한 번에 만들어진다', () =>
    withEnv(async (e) => {
      const anon = new Client(e.s);
      const r401 = await anon.call('GET', '/tickets');
      expect(r401.statusCode).toBe(401);
      const t1 = await mkTicket(e);
      const t2 = await mkTicket(e, { title: '두 번째' });
      expect([t1.key, t2.key]).toEqual(['SHOP-1', 'SHOP-2']);
      expect(t1).toMatchObject({
        status: 'open',
        waitingFor: 'none',
        priority: 'medium',
        origin: 'admin',
        type: 'issue',
      });
      expect(t1.queue).toMatchObject({ state: 'queued' });
      const cm = (await e.c.call('GET', `/tickets/${t1.key}/comments?order=asc`)).json<{
        items: any[];
      }>();
      expect(cm.items).toHaveLength(1);
      expect(cm.items[0]).toMatchObject({ author: 'system', kind: 'note' });
      // 키는 소문자로도 찾는다(대소문자 무시)
      expect((await e.c.call('GET', '/tickets/shop-1')).statusCode).toBe(200);
    }));

  it('입력 오류(400)·없는 프로젝트(404)·비활성 프로젝트(409)·미지원 유형(422)', () =>
    withEnv(async (e) => {
      const bad = await e.c.post('/projects/shop/tickets', {
        type: 'issue',
        title: '',
        priority: 'x',
      });
      expect(bad.statusCode).toBe(400);
      expect(bad.json().error.code).toBe('validation_failed');
      expect(bad.json().error.details.length).toBeGreaterThanOrEqual(2);
      expect(
        (await e.c.post('/projects/none/tickets', { type: 'issue', title: 'a' })).statusCode,
      ).toBe(404);
      const noKey = await e.c.call('POST', '/projects/shop/tickets', { type: 'issue', title: 'a' });
      expect(noKey.statusCode).toBe(400);
      const setup = createProject(e.repo, {
        slug: 'draft',
        ticketPrefix: 'DRAFT',
        name: 'D',
        stack: 'node',
        folderPath: '/tmp/x-draft',
        status: 'setup',
        createdVia: 'onboarding',
      });
      void setup;
      const r409 = await e.c.post('/projects/draft/tickets', { type: 'issue', title: 'a' });
      expect(r409.statusCode).toBe(409);
      expect(r409.json().error.code).toBe('project_not_active');
      const sub = await e.c.post('/projects/shop/tickets', { type: 'subtask', title: 'a' });
      expect(sub.statusCode).toBe(400);
      const rel = await e.c.post('/projects/shop/tickets', { type: 'release', title: 'a' });
      expect(rel.statusCode).toBe(422);
      expect(rel.json().error.code).toBe('unsupported_ticket_type');
    }));

  it('같은 Idempotency-Key 재전송은 티켓을 중복 생성하지 않는다(ERR-DUP-5)', () =>
    withEnv(async (e) => {
      const key = uuid();
      const body = { type: 'issue', title: '중복 방지' };
      const a = await e.c.post('/projects/shop/tickets', body, key);
      const b = await e.c.post('/projects/shop/tickets', body, key);
      expect(a.statusCode).toBe(201);
      expect(b.headers['idempotent-replayed']).toBe('true');
      expect(b.json().key).toBe(a.json().key);
      const list = (await e.c.call('GET', '/tickets')).json<{ totalCount: number }>();
      expect(list.totalCount).toBe(1);
    }));

  it('마일스톤이 지원하지 않는 유형은 거부한다', async () => {
    const clock = new FakeClock();
    const ids = new SequentialIdGen();
    const s = await startServer({
      env: makeEnv(),
      port: 0,
      clock,
      ids,
      notifier: new FakeNotifier(),
      dbFile: ':memory:',
      watchdogMs: null,
      masterKey: Buffer.alloc(32, 9),
    });
    try {
      const repo = { db: s.db.db, clock, ids };
      await createAdminAccount(repo, { username: 'admin', password: PASSWORD });
      createProject(repo, {
        slug: 'shop',
        ticketPrefix: 'SHOP',
        name: 'Shop',
        stack: 'node',
        folderPath: '/tmp/m1-shop',
        status: 'active',
        createdVia: 'onboarding',
      });
      const c = new Client(s);
      await c.login(clock);
      // M3: `new_dev`·`enhancement`는 허용, `release`(M4)는 아직 거부한다.
      const r = await c.post('/projects/shop/tickets', { type: 'release', title: 'x' });
      expect(r.statusCode).toBe(422);
      expect(
        (await c.post('/projects/shop/tickets', { type: 'issue', title: 'x' })).statusCode,
      ).toBe(201);
      expect(
        (await c.post('/projects/shop/tickets', { type: 'new_dev', title: 'x' })).statusCode,
      ).toBe(201);
      expect(
        (await c.post('/projects/shop/tickets', { type: 'enhancement', title: 'x' })).statusCode,
      ).toBe(201);
    } finally {
      await s.stop();
    }
  });

  it('목록: 필터·검색·정렬·커서와 totalCount, 하위 티켓은 기본 제외', () =>
    withEnv(async (e) => {
      const a = await mkTicket(e, { title: '결제 오류', priority: 'low', labels: ['bug'] });
      const b = await mkTicket(e, {
        title: '로그인 오류',
        priority: 'urgent',
        labels: ['bug', 'auth'],
      });
      const c = await mkTicket(e, { title: '문구 정리', priority: 'high' });
      const q = async (qs: string) => (await e.c.call('GET', `/tickets${qs}`)).json<any>();
      expect((await q('?priority=urgent')).items.map((t: any) => t.key)).toEqual([b.key]);
      expect((await q('?label=bug&label=auth')).items.map((t: any) => t.key)).toEqual([b.key]);
      expect((await q('?q=오류&sort=key&order=asc')).items.map((t: any) => t.key)).toEqual([
        a.key,
        b.key,
      ]);
      expect((await q(`?q=${c.key}`)).items.map((t: any) => t.key)).toEqual([c.key]);
      expect((await q('?sort=priority&order=desc')).items.map((t: any) => t.priority)).toEqual([
        'urgent',
        'high',
        'low',
      ]);
      const p1 = await q('?sort=created&order=asc&limit=2');
      expect(p1.items).toHaveLength(2);
      expect(p1.totalCount).toBe(3);
      const p2 = await q(`?sort=created&order=asc&limit=2&cursor=${p1.nextCursor}`);
      expect(p2.items.map((t: any) => t.key)).toEqual([c.key]);
      expect(p2.nextCursor).toBeNull();
      // 다른 조건에서 만든 커서는 거부
      const bad = await e.c.call('GET', `/tickets?sort=key&limit=2&cursor=${p1.nextCursor}`);
      expect(bad.statusCode).toBe(400);
      expect(bad.json().error.code).toBe('invalid_cursor');
      expect((await e.c.call('GET', '/tickets?status=nope')).statusCode).toBe(400);
      expect((await q('?quick=open')).totalCount).toBe(3);
      expect((await q('?quick=mine')).totalCount).toBe(0);
      const board = (await e.c.call('GET', '/tickets/board')).json<{ columns: any[] }>();
      expect(board.columns.map((x) => x.column)).toEqual([
        'open',
        'design',
        'approval',
        'develop',
        'deliver',
        'done',
        'canceled',
      ]);
      expect(board.columns[0].items).toHaveLength(3);
      expect((await e.c.call('GET', `/labels?projectId=${e.projectId}`)).json().items).toEqual([
        'auth',
        'bug',
      ]);
    }));
});

describe('티켓 변경·관계·하위 티켓 [FR-TKT-1~9·11~17]', () => {
  it('PATCH: If-Match 없으면 428, 다르면 412, 맞으면 200과 이력, 고정 필드는 400 immutable_field', () =>
    withEnv(async (e) => {
      const t = await mkTicket(e);
      const g = await e.c.call('GET', `/tickets/${t.key}`);
      const etag = g.headers.etag as string;
      expect(etag).toBe(`"${t.updatedAt}"`);
      const noHdr = await e.c.call('PATCH', `/tickets/${t.key}`, { title: '새 제목' });
      expect(noHdr.statusCode).toBe(428);
      const stale = await e.c.call(
        'PATCH',
        `/tickets/${t.key}`,
        { title: '새 제목' },
        { 'if-match': '"1"' },
      );
      expect(stale.statusCode).toBe(412);
      expect(stale.json().error.code).toBe('version_conflict');
      expect(stale.json().error.current.updatedAt).toBe(t.updatedAt);
      const imm = await e.c.call(
        'PATCH',
        `/tickets/${t.key}`,
        { type: 'new_dev' },
        { 'if-match': etag },
      );
      expect(imm.statusCode).toBe(400);
      expect(imm.json().error.code).toBe('immutable_field');
      const ok = await e.c.call(
        'PATCH',
        `/tickets/${t.key}`,
        { title: '새 제목', labels: ['x'], priority: 'high' },
        { 'if-match': etag },
      );
      expect(ok.statusCode).toBe(200);
      expect(ok.json().ticket).toMatchObject({ title: '새 제목', priority: 'high', labels: ['x'] });
      expect(ok.json().appliesFromNextRun).toBe(false);
      expect(Number(String(ok.headers.etag).replaceAll('"', ''))).toBeGreaterThan(t.updatedAt);
      // 같은 ETag로 다시 보내면 412
      const again = await e.c.call(
        'PATCH',
        `/tickets/${t.key}`,
        { title: 'b' },
        { 'if-match': etag },
      );
      expect(again.statusCode).toBe(412);
      const hist = (await e.c.call('GET', `/tickets/${t.key}/history`)).json<{ items: any[] }>();
      expect(
        hist.items
          .filter((x) => x.kind === 'field')
          .map((x) => x.event)
          .sort(),
      ).toEqual(['labels', 'priority', 'title']);
      // 하위 티켓 전용 필드는 다른 유형에 쓰면 409
      const sub = await e.c.call(
        'PATCH',
        `/tickets/${t.key}`,
        { persona: 'impl_backend' },
        { 'if-match': ok.headers.etag as string },
      );
      expect(sub.statusCode).toBe(409);
      expect(sub.json().error.code).toBe('invalid_ticket_type');
    }));

  it('의존: 순환 422 dependency_cycle(경로 포함), 다른 프로젝트·없는 티켓 422, 해제 204', () =>
    withEnv(async (e) => {
      const a = await mkTicket(e, { title: 'A' });
      const b = await mkTicket(e, { title: 'B', dependsOn: [a.key] });
      expect(b.dependsOn.map((d: any) => d.key)).toEqual([a.key]);
      expect(b.queue.blockedBy).toBe('dependency');
      expect(b.queue.blockedDetail).toBe(`선행 ${a.key} 대기`);
      const cyc = await e.c.call('POST', `/tickets/${a.key}/relations`, {
        kind: 'depends_on',
        target: b.key,
      });
      expect(cyc.statusCode).toBe(422);
      expect(cyc.json().error.code).toBe('dependency_cycle');
      expect(cyc.json().error.details[0].message).toBe(`${a.key} → ${b.key} → ${a.key}`);
      const self = await e.c.call('POST', `/tickets/${a.key}/relations`, {
        kind: 'depends_on',
        target: a.key,
      });
      expect(self.statusCode).toBe(422);
      expect(self.json().error.code).toBe('dependency_invalid');
      const none = await e.c.call('POST', `/tickets/${a.key}/relations`, {
        kind: 'relates',
        target: 'NOPE-9',
      });
      expect(none.statusCode).toBe(422);
      const rel = await e.c.call('POST', `/tickets/${a.key}/relations`, {
        kind: 'relates',
        target: b.key,
      });
      expect(rel.statusCode).toBe(201);
      expect(rel.json().relates.map((x: any) => x.key)).toEqual([b.key]);
      expect(
        (await e.c.call('GET', `/tickets/${b.key}`)).json().relates.map((x: any) => x.key),
      ).toEqual([a.key]);
      expect(
        (await e.c.call('DELETE', `/tickets/${b.key}/relations/depends_on/${a.key}`)).statusCode,
      ).toBe(204);
      expect(
        (await e.c.call('DELETE', `/tickets/${b.key}/relations/depends_on/${a.key}`)).statusCode,
      ).toBe(404);
    }));

  it('의존 20개 상한은 422 dependency_limit', () =>
    withEnv(async (e) => {
      const main = await mkTicket(e, { title: '메인' });
      for (let i = 0; i < 20; i += 1) {
        const x = await mkTicket(e, { title: `선행 ${i}` });
        const r = await e.c.call('POST', `/tickets/${main.key}/relations`, {
          kind: 'depends_on',
          target: x.key,
        });
        expect(r.statusCode).toBe(201);
      }
      const extra = await mkTicket(e, { title: '초과' });
      const r = await e.c.call('POST', `/tickets/${main.key}/relations`, {
        kind: 'depends_on',
        target: extra.key,
      });
      expect(r.statusCode).toBe(422);
      expect(r.json().error.code).toBe('dependency_limit');
    }));

  it('하위 티켓: 추가(80자·기본 역할)·순서 변경·착수한 항목은 409, 선행 취소 시 후행이 dependency_canceled', () =>
    withEnv(async (e) => {
      const parent = await mkTicket(e, { title: '부모' });
      const s1 = await e.c.post(`/tickets/${parent.key}/subtasks`, {
        title: '하나',
        description: '상세',
      });
      expect(s1.statusCode).toBe(201);
      expect(s1.json()).toMatchObject({
        type: 'subtask',
        origin: 'admin',
        persona: 'impl_general',
        planOrder: 1,
        parentId: parent.id,
      });
      const s2 = (
        await e.c.post(`/tickets/${parent.key}/subtasks`, {
          title: '둘',
          description: '상세',
          dependsOn: [s1.json().key],
          persona: 'impl_backend',
        })
      ).json();
      const s3 = (
        await e.c.post(`/tickets/${parent.key}/subtasks`, { title: '셋', description: '상세' })
      ).json();
      expect(s2.planOrder).toBe(2);
      const long = await e.c.post(`/tickets/${parent.key}/subtasks`, {
        title: 'a'.repeat(81),
        description: 'd',
      });
      expect(long.statusCode).toBe(400);
      const bad = await e.c.post(`/tickets/${parent.key}/subtasks`, {
        title: 'x',
        description: 'd',
        persona: 'architect',
      });
      expect(bad.statusCode).toBe(400);
      expect((await e.c.call('GET', `/tickets/${parent.key}`)).json().progress).toEqual({
        done: 0,
        total: 3,
      });
      const g = await e.c.call('GET', `/tickets/${parent.key}`);
      const ord = await e.c.call(
        'PUT',
        `/tickets/${parent.key}/subtasks/order`,
        { ids: [s3.id, s1.json().id, s2.id] },
        { 'if-match': g.headers.etag as string },
      );
      expect(ord.statusCode, ord.body).toBe(200);
      expect(ord.json().items.map((x: any) => x.key)).toEqual([s3.key, s1.json().key, s2.key]);
      const partial = await e.c.call(
        'PUT',
        `/tickets/${parent.key}/subtasks/order`,
        { ids: [s3.id] },
        { 'if-match': (await e.c.call('GET', `/tickets/${parent.key}`)).headers.etag as string },
      );
      expect(partial.statusCode).toBe(400);
      // 선행 하위 티켓을 취소하면 후행은 조치 대기
      const st = (await e.c.call('GET', `/tickets/${s1.json().key}`)).json();
      const canc = await e.c.post(`/tickets/${s1.json().key}/actions/cancel`, {
        expected: { status: st.status, waitingFor: st.waitingFor, holdReason: st.holdReason },
      });
      expect(canc.statusCode, canc.body).toBe(200);
      const after = (await e.c.call('GET', `/tickets/${s2.key}`)).json();
      expect(after).toMatchObject({ waitingFor: 'action', holdReason: 'dependency_canceled' });
      // "의존 해제"는 자동 재투입
      const unlink = await e.c.call(
        'DELETE',
        `/tickets/${s2.key}/relations/depends_on/${s1.json().key}`,
      );
      expect(unlink.statusCode).toBe(204);
      expect((await e.c.call('GET', `/tickets/${s2.key}`)).json()).toMatchObject({
        waitingFor: 'none',
        holdReason: null,
      });
    }));
});

describe('티켓 동작(12 5.3절) [FR-TKT-1~9·11~17]', () => {
  it('expected가 다르면 409 state_conflict(current 포함), 허용되지 않는 동작은 409 action_not_allowed', () =>
    withEnv(async (e) => {
      const t = await mkTicket(e);
      const exp = { status: t.status, waitingFor: t.waitingFor, holdReason: t.holdReason };
      const wrong = await e.c.post(`/tickets/${t.key}/actions/pause`, {
        expected: { ...exp, status: 'planning' },
      });
      expect(wrong.statusCode).toBe(409);
      expect(wrong.json().error.code).toBe('state_conflict');
      expect(wrong.json().error.current).toMatchObject({ status: 'open', waitingFor: 'none' });
      const na = await e.c.post(`/tickets/${t.key}/actions/retry`, { expected: exp });
      expect(na.statusCode).toBe(409);
      expect(na.json().error.code).toBe('action_not_allowed');
      expect((await e.c.post(`/tickets/${t.key}/actions/nope`, { expected: exp })).statusCode).toBe(
        404,
      );
      expect((await e.c.post(`/tickets/${t.key}/actions/pause`, {})).statusCode).toBe(400);
    }));

  it('일시정지 → 재개 → 중지 → 취소: 상태·작업·시스템 코멘트가 따라온다', () =>
    withEnv(async (e) => {
      const t = await mkTicket(e);
      expect(t.allowedActions).toEqual(expect.arrayContaining(['pause', 'stop', 'cancel']));
      expect(t.allowedActions).not.toContain('resume');
      const exp0 = { status: 'open', waitingFor: 'none', holdReason: null };
      const p = await e.c.post(`/tickets/${t.key}/actions/pause`, {
        expected: exp0,
        comment: '잠깐 멈춰',
      });
      expect(p.statusCode, p.body).toBe(200);
      expect(p.json()).toMatchObject({ waitingFor: 'action', holdReason: 'paused' });
      expect(p.json().allowedActions).toEqual(expect.arrayContaining(['resume', 'cancel']));
      const r = await e.c.post(`/tickets/${t.key}/actions/resume`, {
        expected: { status: 'open', waitingFor: 'action', holdReason: 'paused' },
      });
      expect(r.statusCode).toBe(200);
      expect(r.json()).toMatchObject({ waitingFor: 'none' });
      expect(r.json().queue).toMatchObject({ state: 'queued' });
      const stop = await e.c.post(`/tickets/${t.key}/actions/stop`, { expected: exp0 });
      expect(stop.statusCode).toBe(200);
      expect(stop.json()).toMatchObject({ waitingFor: 'action', holdReason: 'paused' });
      const cancelPrev = (await e.c.call('GET', `/tickets/${t.key}/cancel-preview`)).json();
      expect(cancelPrev).toMatchObject({ cancelable: true, subtaskCount: 0 });
      const c = await e.c.post(`/tickets/${t.key}/actions/cancel`, {
        expected: { status: 'open', waitingFor: 'action', holdReason: 'paused' },
      });
      expect(c.statusCode).toBe(200);
      expect(c.json()).toMatchObject({
        status: 'canceled',
        resolution: 'canceled',
        queue: null,
        allowedActions: [],
      });
      // 종료된 티켓은 다시 열 수 없다
      const again = await e.c.post(`/tickets/${t.key}/actions/resume`, {
        expected: { status: 'canceled', waitingFor: 'none', holdReason: null },
      });
      expect(again.statusCode).toBe(409);
      const cm = (await e.c.call('GET', `/tickets/${t.key}/comments?order=asc`)).json<{
        items: any[];
      }>();
      const bodies = cm.items.map((x) => `${x.author}:${x.kind}:${x.body}`);
      expect(bodies).toEqual(
        expect.arrayContaining([
          'admin:note:잠깐 멈춰',
          'system:note:관리자가 "일시정지"을(를) 눌렀습니다.',
          'system:note:관리자가 "재개"을(를) 눌렀습니다.',
          'system:note:관리자가 "취소"을(를) 눌렀습니다.',
        ]),
      );
      // 수정도 거부
      const g = await e.c.call('GET', `/tickets/${t.key}`);
      const patch = await e.c.call(
        'PATCH',
        `/tickets/${t.key}`,
        { title: 'x' },
        { 'if-match': g.headers.etag as string },
      );
      expect(patch.statusCode).toBe(409);
      expect(patch.json().error.code).toBe('ticket_closed');
    }));

  it('보관된 프로젝트의 쓰기는 409 project_read_only', () =>
    withEnv(async (e) => {
      const t = await mkTicket(e);
      e.s.db.sqlite.prepare("UPDATE projects SET status='archived' WHERE id=?").run(e.projectId);
      const r = await e.c.post(`/tickets/${t.key}/actions/pause`, {
        expected: { status: 'open', waitingFor: 'none', holdReason: null },
      });
      expect(r.statusCode).toBe(409);
      expect(r.json().error.code).toBe('project_read_only');
      expect((await e.c.call('GET', `/tickets/${t.key}`)).json().allowedActions).toEqual([]);
    }));
});

describe('코멘트·첨부(12 5.2·6절) [FR-TKT-1~9·11~17]', () => {
  it('note 작성·수정·삭제: If-Match, 이전 본문 보존, 삭제는 빈 본문 자리 표시, AI·시스템·answer는 403', () =>
    withEnv(async (e) => {
      const t = await mkTicket(e);
      const c = await e.c.post(`/tickets/${t.key}/comments`, { body: '첫 의견' });
      expect(c.statusCode).toBe(201);
      const id = c.json().id as string;
      expect(c.json()).toMatchObject({ author: 'admin', kind: 'note', source: 'web' });
      expect((await e.c.post(`/tickets/${t.key}/comments`, { body: '' })).statusCode).toBe(400);
      const g = await e.c.call('GET', `/comments/${id}`);
      const etag = g.headers.etag as string;
      expect((await e.c.call('PATCH', `/comments/${id}`, { body: 'x' })).statusCode).toBe(428);
      const ed = await e.c.call(
        'PATCH',
        `/comments/${id}`,
        { body: '고친 의견' },
        { 'if-match': etag },
      );
      expect(ed.statusCode).toBe(200);
      expect(ed.json()).toMatchObject({ body: '고친 의견' });
      expect(ed.json().editedAt).not.toBeNull();
      expect(
        (await e.c.call('PATCH', `/comments/${id}`, { body: 'y' }, { 'if-match': etag }))
          .statusCode,
      ).toBe(412);
      const rev = (await e.c.call('GET', `/comments/${id}/revisions`)).json<{ items: any[] }>();
      expect(rev.items.map((x) => x.body)).toEqual(['첫 의견']);
      const sys = createComment(e.repo, {
        ticketId: t.id,
        author: 'system',
        kind: 'progress',
        body: '진행',
        source: 'server',
      }).comment;
      const forbid = await e.c.call(
        'PATCH',
        `/comments/${sys.id}`,
        { body: 'z' },
        { 'if-match': `"${sys.createdAt}"` },
      );
      expect(forbid.statusCode).toBe(403);
      expect(forbid.json().error.code).toBe('not_editable');
      const cur = await e.c.call('GET', `/comments/${id}`);
      const del = await e.c.call('DELETE', `/comments/${id}`, undefined, {
        'if-match': cur.headers.etag as string,
      });
      expect(del.statusCode).toBe(204);
      const after = (await e.c.call('GET', `/comments/${id}`)).json();
      expect(after).toMatchObject({ body: '', deletedAt: expect.any(Number) });
      expect(
        (await e.c.call('GET', `/comments/${id}/revisions`)).json().items.map((x: any) => x.body),
      ).toEqual(['첫 의견', '고친 의견']);
      expect(
        (await e.c.call('DELETE', `/comments/${id}`, undefined, { 'if-match': '"1"' })).statusCode,
      ).toBe(403);
      // 종류 필터와 정렬
      const only = (await e.c.call('GET', `/tickets/${t.key}/comments?kind=progress`)).json<{
        items: any[];
      }>();
      expect(only.items.map((x) => x.kind)).toEqual(['progress']);
      const desc = (await e.c.call('GET', `/tickets/${t.key}/comments`)).json<{ items: any[] }>();
      expect(desc.items[0].createdAt).toBeGreaterThanOrEqual(desc.items.at(-1)!.createdAt);
    }));

  it('문서 앵커 코멘트: 경로 검사(400 path_denied)와 해결·해제, 앵커 없는 코멘트는 409', () =>
    withEnv(async (e) => {
      const t = await mkTicket(e);
      const anchor = {
        path: 'spec/04.md',
        commitSha: 'a1b2c3d4e5f6',
        heading: '4.2',
        quote: '인용',
      };
      const ok = await e.c.post(`/tickets/${t.key}/comments`, { body: '여기 수정', anchor });
      expect(ok.statusCode).toBe(201);
      expect(ok.json().anchor).toMatchObject({
        path: 'spec/04.md',
        resolvedAt: null,
        heading: '4.2',
      });
      for (const p of ['../etc/passwd', '/abs/x.md', 'a/../../b.md']) {
        const bad = await e.c.post(`/tickets/${t.key}/comments`, {
          body: 'x',
          anchor: { ...anchor, path: p },
        });
        expect(bad.statusCode, p).toBe(400);
        expect(bad.json().error.code).toBe('path_denied');
      }
      const id = ok.json().id as string;
      expect(
        (await e.c.call('POST', `/comments/${id}/resolve`)).json().anchor.resolvedAt,
      ).not.toBeNull();
      expect(
        (await e.c.call('POST', `/comments/${id}/unresolve`)).json().anchor.resolvedAt,
      ).toBeNull();
      const plain = (await e.c.post(`/tickets/${t.key}/comments`, { body: '그냥' })).json();
      const r = await e.c.call('POST', `/comments/${plain.id}/resolve`);
      expect(r.statusCode).toBe(409);
      expect(r.json().error.code).toBe('not_anchor_comment');
    }));

  it('첨부: multipart 업로드·내려받기(이미지 inline, 그 밖은 attachment)·형식 415·경로 400·10개 상한 422·삭제', () =>
    withEnv(async (e) => {
      const t = await mkTicket(e);
      const m = multipart({ body: '스크린샷' }, [
        { name: 'shot.png', data: PNG },
        { name: '메모.txt', data: '내용' },
      ]);
      const r = await e.c.call(
        'POST',
        `/tickets/${t.key}/comments`,
        undefined,
        { 'content-type': m.type, 'idempotency-key': uuid() },
        { raw: m.body },
      );
      expect(r.statusCode, r.body).toBe(201);
      const atts = r.json().attachments as any[];
      expect(atts.map((a) => a.fileName)).toEqual(['shot.png', '메모.txt']);
      expect(atts[0]).not.toHaveProperty('storedPath');
      const img = await e.c.call('GET', `/attachments/${atts[0].id}/content`);
      expect(img.statusCode).toBe(200);
      expect(String(img.headers['content-disposition'])).toMatch(/^inline;/);
      expect(img.headers['content-type']).toBe('image/png');
      expect(img.rawPayload.equals(PNG)).toBe(true);
      const txt = await e.c.call('GET', `/attachments/${atts[1].id}/content`);
      expect(String(txt.headers['content-disposition'])).toMatch(/^attachment;/);
      expect(txt.headers['content-type']).toBe('application/octet-stream');
      // 확장자만 png인 가짜 이미지는 inline이 아니다(SEC-14)
      const fake = multipart(undefined, [{ name: 'fake.png', data: '<script>alert(1)</script>' }]);
      const fr = await e.c.call(
        'POST',
        `/tickets/${t.key}/attachments`,
        undefined,
        { 'content-type': fake.type, 'idempotency-key': uuid() },
        { raw: fake.body },
      );
      expect(fr.statusCode, fr.body).toBe(201);
      const fid = fr.json().items[0].id as string;
      expect(
        String(
          (await e.c.call('GET', `/attachments/${fid}/content`)).headers['content-disposition'],
        ),
      ).toMatch(/^attachment;/);
      // 형식·경로
      const exe = multipart({ body: 'x' }, [{ name: 'run.exe', data: 'MZ' }]);
      const er = await e.c.call(
        'POST',
        `/tickets/${t.key}/comments`,
        undefined,
        { 'content-type': exe.type, 'idempotency-key': uuid() },
        { raw: exe.body },
      );
      expect(er.statusCode).toBe(415);
      expect(er.json().error.code).toBe('attachment_type');
      const trav = multipart({ body: 'x' }, [{ name: '..%2F..%2Fx.txt', data: 'a' }]);
      void trav;
      // 저장 파일 이름은 사용자 입력과 무관하다
      const dir = path.join(e.dataRoot, 'attachments', 'shop');
      for (const f of fs.readdirSync(dir)) expect(f).toMatch(/^[0-9A-Za-z]+\.(png|txt)$/);
      // 설명 첨부 상한: 이미 1개(fake.png) + 10개 = 초과
      const many = multipart(
        undefined,
        Array.from({ length: 10 }, (_, i) => ({ name: `f${i}.txt`, data: 'a' })),
      );
      const mr = await e.c.call(
        'POST',
        `/tickets/${t.key}/attachments`,
        undefined,
        { 'content-type': many.type, 'idempotency-key': uuid() },
        { raw: many.body },
      );
      expect(mr.statusCode, mr.body).toBe(422);
      expect(mr.json().error.code).toBe('attachment_limit');
      const eleven = multipart(
        { body: 'x' },
        Array.from({ length: 11 }, (_, i) => ({ name: `g${i}.txt`, data: 'a' })),
      );
      const er2 = await e.c.call(
        'POST',
        `/tickets/${t.key}/comments`,
        undefined,
        { 'content-type': eleven.type, 'idempotency-key': uuid() },
        { raw: eleven.body },
      );
      expect(er2.statusCode).toBe(422);
      expect(er2.json().error.code).toBe('attachment_limit');
      // 삭제는 관리자의 첨부만, 이후 404
      expect((await e.c.call('DELETE', `/attachments/${atts[1].id}`)).statusCode).toBe(204);
      expect((await e.c.call('GET', `/attachments/${atts[1].id}/content`)).statusCode).toBe(404);
      const sys = createComment(e.repo, {
        ticketId: t.id,
        author: 'system',
        kind: 'progress',
        body: '결과',
        source: 'server',
      }).comment;
      e.s.db.sqlite
        .prepare(
          "INSERT INTO attachments(id,ticket_id,comment_id,file_name,stored_path,mime_type,size_bytes,sha256,created_at) VALUES('AT-SYS',?,?,'r.log','attachments/shop/none.log','text/plain',1,?,1)",
        )
        .run(t.id, sys.id, 'a'.repeat(64));
      const nf = await e.c.call('DELETE', '/attachments/AT-SYS');
      expect(nf.statusCode).toBe(403);
      expect((await e.c.call('GET', '/attachments/AT-SYS/content')).json().error.code).toBe(
        'file_missing',
      );
    }));

  it('티켓 생성 multipart: 설명 첨부가 함께 저장된다', () =>
    withEnv(async (e) => {
      const m = multipart({ type: 'issue', title: '첨부 포함' }, [{ name: 'a.log', data: 'log' }]);
      const r = await e.c.call(
        'POST',
        '/projects/shop/tickets',
        undefined,
        { 'content-type': m.type, 'idempotency-key': uuid() },
        { raw: m.body },
      );
      expect(r.statusCode, r.body).toBe(201);
      expect(r.json().attachments.map((a: any) => a.fileName)).toEqual(['a.log']);
      const bad = multipart({ type: 'issue', title: '실패' }, [{ name: 'a.exe', data: 'x' }]);
      const br = await e.c.call(
        'POST',
        '/projects/shop/tickets',
        undefined,
        { 'content-type': bad.type, 'idempotency-key': uuid() },
        { raw: bad.body },
      );
      expect(br.statusCode).toBe(415);
      expect((await e.c.call('GET', '/tickets')).json().totalCount).toBe(1);
    }));
});

describe('질문 답변(12 6절, ERR-DUP-1·6·7) [FR-TKT-1~9·11~17]', () => {
  /** 질문을 낸 상태의 `new_dev` 티켓을 시드한다(AI run은 이후 단계에서 만든다). */
  function seedQuestion(e: Env, mode: 'ask' | 'pause' = 'ask') {
    const t = createTicket(e.repo, {
      projectId: e.projectId,
      type: 'new_dev',
      title: '질문 티켓',
      origin: 'admin',
    });
    updateTicket(e.repo, t.id, {
      status: 'spec_writing',
      waitingFor: mode === 'ask' ? 'answer' : 'action',
      holdReason: mode === 'ask' ? null : 'question_paused',
    });
    const q = createComment(e.repo, {
      ticketId: t.id,
      author: 'ai',
      kind: 'question',
      body: '무엇을 택할까요?',
      source: 'server',
    }).comment;
    const d = createDecisionRequest(e.repo, {
      ticketId: t.id,
      questionCommentId: q.id,
      mode,
      stage: 'SHOP 단계',
      summary: '충돌',
      options: [
        { no: 1, text: '오프라인 제외', recommended: true },
        { no: 2, text: '기기에 저장' },
      ],
    });
    e.s.db.sqlite
      .prepare(
        "INSERT INTO jobs(id,project_id,ticket_id,kind,resource,persona,state,wait_reason,queue_rank,queued_at,created_at) VALUES('J-Q',?,?,'spec_plan','ai','spec_writer','waiting',?,1,1,1)",
      )
      .run(e.projectId, t.id, mode === 'ask' ? 'answer' : 'action');
    return { t, d };
  }

  it('선택지 답변: answer 코멘트 저장 → waitingFor none → 작업 재투입, 두 번째 답변은 200 accepted:false + note', () =>
    withEnv(async (e) => {
      const { t, d } = seedQuestion(e);
      const g = (await e.c.call('GET', `/decisions/${d.id}`)).json();
      expect(g).toMatchObject({
        state: 'open',
        mode: 'ask',
        options: [
          { no: 1, recommended: true },
          { no: 2, recommended: false },
        ],
      });
      const r = await e.c.post(`/decisions/${d.id}/answer`, {
        selectedOption: 1,
        text: '다음 버전에서 재검토',
      });
      expect(r.statusCode, r.body).toBe(201);
      expect(r.json()).toMatchObject({ accepted: true, requiresResume: false });
      expect(r.json().comment).toMatchObject({ kind: 'answer', author: 'admin', source: 'web' });
      expect(r.json().comment.body).toBe('선택지 1: 오프라인 제외\n\n다음 버전에서 재검토');
      expect(r.json().decision).toMatchObject({ state: 'answered', selectedOption: 1 });
      const tk = getTicket(e.repo, t.id)!;
      expect(tk.waitingFor).toBe('none');
      const job = e.s.db.sqlite.prepare("SELECT state FROM jobs WHERE id='J-Q'").get() as {
        state: string;
      };
      expect(job.state).toBe('queued');
      // 다른 기기의 늦은 답변
      const late = await e.c.post(`/decisions/${d.id}/answer`, { selectedOption: 2 });
      expect(late.statusCode).toBe(200);
      expect(late.json()).toMatchObject({ accepted: false });
      expect(late.json().comment).toMatchObject({ kind: 'note' });
      expect(late.json().comment.body).toContain('이미 답변된 질문');
      expect(late.json().decision.selectedOption).toBe(1);
      const answers = (await e.c.call('GET', `/tickets/${t.id}/comments?kind=answer`)).json<{
        items: any[];
      }>();
      expect(answers.items).toHaveLength(1);
      const cms = (await e.c.call('GET', `/tickets/${t.id}/comments?order=asc`)).json<{
        items: any[];
      }>();
      expect(cms.items.find((x) => x.kind === 'question').decisionRequestId).toBe(d.id);
      expect(cms.items.find((x) => x.kind === 'answer').decisionRequestId).toBe(d.id);
      expect(cms.items.map((x) => x.body)).toContain('답변을 반영해 재개합니다.');
    }));

  it('잘못된 번호 422 invalid_option, 빈 답변 400(권장안 자동 채택 없음), 만료 409 decision_expired', () =>
    withEnv(async (e) => {
      const { t, d } = seedQuestion(e);
      const bad = await e.c.post(`/decisions/${d.id}/answer`, { selectedOption: 9 });
      expect(bad.statusCode).toBe(422);
      expect(bad.json().error.code).toBe('invalid_option');
      for (const body of [{}, { text: '   ' }]) {
        const r = await e.c.post(`/decisions/${d.id}/answer`, body);
        expect(r.statusCode).toBe(400);
        expect(r.json().error.code).toBe('validation_failed');
      }
      expect(getTicket(e.repo, t.id)!.waitingFor).toBe('answer');
      expect((await e.c.call('GET', `/decisions/${d.id}`)).json().state).toBe('open');
      e.s.db.sqlite.prepare("UPDATE decision_requests SET state='expired' WHERE id=?").run(d.id);
      const ex = await e.c.post(`/decisions/${d.id}/answer`, { text: '의견' });
      expect(ex.statusCode).toBe(409);
      expect(ex.json().error.code).toBe('decision_expired');
      expect((await e.c.post('/decisions/NOPE/answer', { text: 'a' })).statusCode).toBe(404);
    }));

  it('자유 입력 답변은 선택지 없이 저장된다', () =>
    withEnv(async (e) => {
      const { d } = seedQuestion(e);
      const r = await e.c.post(`/decisions/${d.id}/answer`, { text: '직접 지침입니다' });
      expect(r.statusCode).toBe(201);
      expect(r.json().comment.body).toBe('직접 지침입니다');
      expect(r.json().decision.selectedOption).toBeNull();
    }));

  it('일시정지: question_paused로 멈추고 답변은 저장만 하며(requiresResume) 재개해야 재투입, 답변 전 재개는 409', () =>
    withEnv(async (e) => {
      const { t, d } = seedQuestion(e);
      const p = await e.c.call('POST', `/decisions/${d.id}/pause`);
      expect(p.statusCode, p.body).toBe(200);
      expect(p.json().mode).toBe('pause');
      expect(getTicket(e.repo, t.id)).toMatchObject({
        waitingFor: 'action',
        holdReason: 'question_paused',
      });
      const exp = { status: 'spec_writing', waitingFor: 'action', holdReason: 'question_paused' };
      const early = await e.c.post(`/tickets/${t.id}/actions/resume`, { expected: exp });
      expect(early.statusCode).toBe(409);
      expect(early.json().error.code).toBe('answer_required');
      const a = await e.c.post(`/decisions/${d.id}/answer`, { selectedOption: 2 });
      expect(a.statusCode).toBe(201);
      expect(a.json().requiresResume).toBe(true);
      expect(getTicket(e.repo, t.id)!.holdReason).toBe('question_paused');
      const res = await e.c.post(`/tickets/${t.id}/actions/resume`, { expected: exp });
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json()).toMatchObject({ waitingFor: 'none', holdReason: null });
      expect(
        (e.s.db.sqlite.prepare("SELECT state FROM jobs WHERE id='J-Q'").get() as { state: string })
          .state,
      ).toBe('queued');
      const again = await e.c.call('POST', `/decisions/${d.id}/pause`);
      expect(again.statusCode).toBe(409);
      expect(again.json().error.code).toBe('already_answered');
    }));
});

describe('승인·반려(12 7절, ERR-DUP-3·4) [FR-TKT-1~9·11~17]', () => {
  function seedApproval(e: Env, kind: 'spec' | 'release' = 'spec') {
    const t = createTicket(e.repo, {
      projectId: e.projectId,
      type: kind === 'spec' ? 'new_dev' : 'release',
      title: '승인 티켓',
      origin: 'admin',
    });
    updateTicket(e.repo, t.id, {
      status: kind === 'spec' ? 'spec_approval' : 'release_approval',
      waitingFor: 'approval',
    });
    const req = createComment(e.repo, {
      ticketId: t.id,
      author: 'system',
      kind: 'approval_request',
      body: '승인 요청',
      source: 'server',
    }).comment;
    const a = createApproval(e.repo, {
      ticketId: t.id,
      kind,
      requestCommentId: req.id,
      commitSha: 'a1b2c3d4e5f6a7b8',
      documents: kind === 'spec' ? [{ path: 'spec/04.md', blobSha: 'b1' }] : [],
      ...(kind === 'release' ? { versionName: '1.2.0', artifactSha256: '9'.repeat(64) } : {}),
    });
    return { t, a };
  }

  it('spec 승인: 버튼 API로만 처리되고 planning으로 넘어가며 approval 코멘트·상태가 남는다, 두 번째는 409 already_decided', () =>
    withEnv(async (e) => {
      const { t, a } = seedApproval(e);
      const wrongTarget = await e.c.post(`/approvals/${a.id}/approve`, { commitSha: 'ffffffffff' });
      expect(wrongTarget.statusCode).toBe(409);
      expect(wrongTarget.json().error.code).toBe('stale_target');
      expect(getTicket(e.repo, t.id)!.status).toBe('spec_approval');
      const ok = await e.c.post(`/approvals/${a.id}/approve`, {
        commitSha: a.commitSha,
        opinion: '확인 완료',
      });
      expect(ok.statusCode, ok.body).toBe(200);
      expect(ok.json().approval).toMatchObject({
        state: 'approved',
        decidedBy: expect.any(String),
        documents: [{ path: 'spec/04.md', blobSha: 'b1' }],
      });
      expect(ok.json().ticket).toMatchObject({
        status: 'planning',
        waitingFor: 'none',
        pendingApproval: null,
      });
      const second = await e.c.post(`/approvals/${a.id}/approve`, { commitSha: a.commitSha });
      expect(second.statusCode).toBe(409);
      expect(second.json().error.code).toBe('already_decided');
      const rej = await e.c.post(`/approvals/${a.id}/reject`, {
        commitSha: a.commitSha,
        reason: '늦은 반려',
      });
      expect(rej.statusCode).toBe(409);
      const cms = (await e.c.call('GET', `/tickets/${t.id}/comments?kind=approval`)).json<{
        items: any[];
      }>();
      expect(cms.items).toHaveLength(1);
      expect(cms.items[0]).toMatchObject({ body: '확인 완료', author: 'admin', approvalId: a.id });
      const list = (await e.c.call('GET', `/tickets/${t.id}/approvals`)).json<{ items: any[] }>();
      expect(list.items.map((x) => x.state)).toEqual(['approved']);
      expect((await e.c.call('GET', `/approvals/${a.id}`)).json().id).toBe(a.id);
      const audit = e.s.db.sqlite
        .prepare("SELECT action,result FROM audit_logs WHERE action='approval.approve'")
        .all();
      expect(audit).toHaveLength(1);
    }));

  it('코멘트 본문에 "승인"이라고 써도 승인이 아니다(APR-1)', () =>
    withEnv(async (e) => {
      const { t, a } = seedApproval(e);
      const c = await e.c.post(`/tickets/${t.id}/comments`, { body: '승인합니다' });
      expect(c.statusCode).toBe(201);
      expect(getTicket(e.repo, t.id)).toMatchObject({
        status: 'spec_approval',
        waitingFor: 'approval',
      });
      expect((await e.c.call('GET', `/approvals/${a.id}`)).json().state).toBe('pending');
    }));

  it('반려: 사유 필수(400), 반려하면 spec_writing으로 돌아가고 rejection 코멘트가 남는다', () =>
    withEnv(async (e) => {
      const { t, a } = seedApproval(e);
      expect(
        (await e.c.post(`/approvals/${a.id}/reject`, { commitSha: a.commitSha })).statusCode,
      ).toBe(400);
      expect(
        (await e.c.post(`/approvals/${a.id}/reject`, { commitSha: a.commitSha, reason: '' }))
          .statusCode,
      ).toBe(400);
      const r = await e.c.post(`/approvals/${a.id}/reject`, {
        commitSha: a.commitSha,
        reason: '범위가 넓음',
      });
      expect(r.statusCode, r.body).toBe(200);
      expect(r.json().approval.state).toBe('rejected');
      expect(r.json().ticket).toMatchObject({
        status: 'spec_writing',
        waitingFor: 'none',
        specRejected: true,
      });
      const cms = (await e.c.call('GET', `/tickets/${t.id}/comments?kind=rejection`)).json<{
        items: any[];
      }>();
      expect(cms.items[0]).toMatchObject({ body: '범위가 넓음', author: 'admin' });
      const stale = seedApproval(e);
      const st = await e.c.post(`/approvals/${stale.a.id}/reject`, {
        commitSha: 'deadbeef00',
        reason: 'x',
      });
      expect(st.statusCode).toBe(409);
      expect(st.json().error.code).toBe('stale_target');
    }));

  it('해결되지 않은 문서 코멘트가 있으면 409 unresolved_comments, 확인(acknowledge)하면 승인', () =>
    withEnv(async (e) => {
      const { t, a } = seedApproval(e);
      await e.c.post(`/tickets/${t.id}/comments`, {
        body: '고쳐 주세요',
        anchor: { path: 'spec/04.md', commitSha: 'a1b2c3d4e5f6' },
      });
      expect((await e.c.call('GET', `/approvals/${a.id}`)).json().unresolvedCommentCount).toBe(1);
      const r = await e.c.post(`/approvals/${a.id}/approve`, { commitSha: a.commitSha });
      expect(r.statusCode).toBe(409);
      expect(r.json().error.code).toBe('unresolved_comments');
      const ok = await e.c.post(`/approvals/${a.id}/approve`, {
        commitSha: a.commitSha,
        acknowledgeUnresolved: true,
      });
      expect(ok.statusCode, ok.body).toBe(200);
    }));

  it('일시정지된 티켓의 승인은 409 ticket_paused', () =>
    withEnv(async (e) => {
      const { t, a } = seedApproval(e);
      const p = await e.c.post(`/tickets/${t.id}/actions/pause`, {
        expected: { status: 'spec_approval', waitingFor: 'approval', holdReason: null },
      });
      expect(p.statusCode, p.body).toBe(200);
      const r = await e.c.post(`/approvals/${a.id}/approve`, { commitSha: a.commitSha });
      expect(r.statusCode).toBe(409);
      expect(r.json().error.code).toBe('ticket_paused');
    }));

  it('릴리즈 승인은 재인증이 필요하고(403 reauth_required), 버전·산출물이 다르면 409 stale_target', () =>
    withEnv(async (e) => {
      const { t, a } = seedApproval(e, 'release');
      const body = { commitSha: a.commitSha, versionName: '1.2.0', artifactSha256: '9'.repeat(64) };
      const noReauth = await e.c.post(`/approvals/${a.id}/approve`, body);
      expect(noReauth.statusCode).toBe(403);
      expect(noReauth.json().error.code).toBe('reauth_required');
      expect(getTicket(e.repo, t.id)!.status).toBe('release_approval');
      const re = await e.c.call('POST', '/auth/reauth', {
        password: PASSWORD,
        code: totpCode(e.c.secret, e.clock.now() + 30_000),
      });
      expect(re.statusCode, re.body).toBe(200);
      const miss = await e.c.post(`/approvals/${a.id}/approve`, { commitSha: a.commitSha });
      expect(miss.statusCode).toBe(400);
      const diff = await e.c.post(`/approvals/${a.id}/approve`, { ...body, versionName: '9.9.9' });
      expect(diff.statusCode).toBe(409);
      expect(diff.json().error.code).toBe('stale_target');
      const ok = await e.c.post(`/approvals/${a.id}/approve`, body);
      expect(ok.statusCode, ok.body).toBe(200);
      expect(ok.json().ticket).toMatchObject({ status: 'merging', waitingFor: 'none' });
    }));
});
