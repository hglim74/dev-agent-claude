/* eslint-disable @typescript-eslint/no-explicit-any -- 응답 JSON을 느슨하게 읽는 시험 */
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
  createProject,
  createTicket,
  getTicket,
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
  const root = path.join(getTestRoot().root, `tickets-br-${++n}`);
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

const etagOf = async (e: Env, key: string) =>
  (await e.c.call('GET', `/tickets/${key}`)).headers.etag as string;
const patch = async (e: Env, key: string, body: Record<string, unknown>) =>
  e.c.call('PATCH', `/tickets/${key}`, body, { 'if-match': await etagOf(e, key) });
const exp = (t: any) => ({ status: t.status, waitingFor: t.waitingFor, holdReason: t.holdReason });
const setCols = (e: Env, id: string, cols: Record<string, unknown>): void => {
  const keys = Object.keys(cols);
  e.s.db.sqlite.pragma('ignore_check_constraints = ON');
  try {
    e.s.db.sqlite
      .prepare(`UPDATE tickets SET ${keys.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`)
      .run(...keys.map((c) => cols[c]), id);
  } finally {
    e.s.db.sqlite.pragma('ignore_check_constraints = OFF');
  }
};
const mkSub = async (e: Env, parent: string, body: Record<string, unknown> = {}) => {
  const r = await e.c.post(`/tickets/${parent}/subtasks`, {
    title: '하위',
    description: '설명',
    ...body,
  });
  expect(r.statusCode, r.body).toBe(201);
  return r.json<Record<string, any>>();
};

describe('티켓 생성 분기', () => {
  it('설정 검증·플래그·의존 대상 검증', () =>
    withEnv(async (e) => {
      const bad = await e.c.post('/projects/shop/tickets', {
        type: 'issue',
        title: 'x',
        settings: { nope: 1 },
      });
      expect(bad.statusCode).toBe(400);
      const ok = await mkTicket(e, {
        settings: { 'maxTurns.step': 33 },
        stopAfterPlan: true,
        alwaysApproveSpec: true,
      });
      const got = (await e.c.call('GET', `/tickets/${ok.key}`)).json();
      expect(got).toMatchObject({ stopAfterPlan: true, alwaysApproveSpec: true });
      const a = await mkTicket(e);
      const sub = await mkSub(e, a.key);
      const dep = await e.c.post('/projects/shop/tickets', {
        type: 'issue',
        title: 'x',
        dependsOn: [sub.key],
      });
      expect(dep.statusCode).toBe(422);
      const b = await mkTicket(e);
      await e.c.post(`/tickets/${b.key}/actions/cancel`, { expected: exp(b) });
      const dep2 = await e.c.post('/projects/shop/tickets', {
        type: 'issue',
        title: 'x',
        dependsOn: [b.key],
      });
      expect(dep2.statusCode).toBe(422);
      const rel = await e.c.post('/projects/shop/tickets', {
        type: 'issue',
        title: 'x',
        relates: [a.key],
      });
      expect(rel.statusCode).toBe(201);
      const big = await e.c.post('/projects/shop/tickets', {
        type: 'issue',
        title: 'x',
        dependsOn: Array.from({ length: 21 }, (_, i) => `SHOP-${i + 100}`),
      });
      expect([400, 422]).toContain(big.statusCode);
      const rel2 = await e.c.post('/projects/shop/tickets', { type: 'release', title: 'r' });
      expect(rel2.statusCode).toBeGreaterThanOrEqual(400);
    }));
});

describe('티켓 변경 분기', () => {
  it('종료 티켓·설명 잠금·승인된 spec 뒤 설명 변경·플래그', () =>
    withEnv(async (e) => {
      const t = await mkTicket(e);
      const p = await patch(e, t.key, { stopAfterPlan: true, alwaysApproveSpec: true });
      expect(p.statusCode, p.body).toBe(200);
      expect((await patch(e, t.key, { stopAfterPlan: true })).json().ticket.stopAfterPlan).toBe(
        true,
      );
      expect(
        (await patch(e, t.key, { stopAfterPlan: false, alwaysApproveSpec: false })).statusCode,
      ).toBe(200);
      expect((await patch(e, t.key, { title: 'x'.repeat(100) })).statusCode).toBe(200);
      expect((await patch(e, t.key, { description: '새 설명' })).statusCode).toBe(200);
      setCols(e, t.id, { status: 'merging' });
      const locked = await patch(e, t.key, { description: '또 바꿈' });
      expect(locked.json().error.code).toBe('locked_after_merge');
      setCols(e, t.id, { status: 'implementing' });
      const q = createComment(e.repo, {
        ticketId: t.id,
        author: 'system',
        kind: 'note',
        body: 'q',
        source: 'server',
      }).comment;
      const ap = createApproval(e.repo, {
        ticketId: t.id,
        kind: 'spec',
        requestCommentId: q.id,
        commitSha: 'a',
      });
      e.s.db.sqlite.prepare("UPDATE approvals SET state='approved' WHERE id=?").run(ap.id);
      const rc = await patch(e, t.key, { description: '승인 뒤 변경' });
      expect(rc.statusCode, rc.body).toBe(200);
      expect(getTicket(e.repo, t.id)!.requestChangedAt).not.toBeNull();
      // 같은 값·빈 변경은 변경 없음
      expect((await patch(e, t.key, {})).statusCode).toBe(200);
      await e.c.post(`/tickets/${t.key}/actions/cancel`, {
        expected: exp(getTicket(e.repo, t.id)!),
      });
      const closed = await patch(e, t.key, { title: 'z' });
      expect(closed.json().error.code).toBe('ticket_closed');
      const rel = await e.c.post(`/tickets/${t.key}/relations`, {
        kind: 'relates',
        target: 'SHOP-1',
      });
      expect(rel.statusCode).toBe(409);
    }));

  it('하위 티켓: 제목 길이·착수 후 변경·역할·변경 파일·실행 중 적용', () =>
    withEnv(async (e) => {
      const parent = await mkTicket(e);
      const sub = await mkSub(e, parent.key);
      const long = await patch(e, sub.key, { title: 'x'.repeat(81) });
      expect(long.statusCode).toBe(400);
      const ok = await patch(e, sub.key, {
        title: '새 하위',
        description: '새 설명',
        persona: 'impl_backend',
        changeFiles: ['a.ts'],
      });
      expect(ok.statusCode, ok.body).toBe(200);
      expect(ok.json().ticket.changeFiles).toEqual(['a.ts']);
      // 18 4.4절: 역할 변경은 system 코멘트 1건(ACC-AGT-2)
      const roleNotes = e.s.db.sqlite
        .prepare(`SELECT body FROM comments WHERE ticket_id = ? AND body LIKE '역할 변경:%'`)
        .all(sub.id) as { body: string }[];
      expect(roleNotes).toHaveLength(1);
      expect(roleNotes[0]?.body).toContain('(관리자)');
      expect((await patch(e, sub.key, { changeFiles: null })).json().ticket.changeFiles).toBeNull();
      expect((await patch(e, sub.key, { persona: 'impl_backend' })).statusCode).toBe(200);
      setCols(e, sub.id, { status: 'implementing' });
      for (const body of [{ title: 'n' }, { description: 'n' }, { changeFiles: ['b'] }]) {
        const r = await patch(e, sub.key, body);
        expect(r.json().error.code).toBe('subtask_started');
      }
      const dep = await e.c.post(`/tickets/${sub.key}/relations`, {
        kind: 'relates',
        target: parent.key,
      });
      expect(dep.statusCode).toBe(201);
      const dep2 = await e.c.post(`/tickets/${sub.key}/relations`, {
        kind: 'depends_on',
        target: parent.key,
      });
      expect(dep2.statusCode).toBe(409);
      const rm = await e.c.call('DELETE', `/tickets/${sub.key}/relations/depends_on/${parent.key}`);
      expect(rm.statusCode).toBe(409);
    }));

  it('실행 중 변경은 다음 run부터 적용된다는 표시', () =>
    withEnv(async (e) => {
      const t = await mkTicket(e);
      e.s.db.sqlite.prepare("UPDATE jobs SET state='running' WHERE ticket_id=?").run(t.id);
      const r = await patch(e, t.key, { title: '실행 중 변경' });
      expect(r.json().appliesFromNextRun).toBe(true);
    }));
});

describe('관계 분기', () => {
  it('유형 제한·중복·취소 선행·해제', () =>
    withEnv(async (e) => {
      const a = await mkTicket(e);
      const b = await mkTicket(e);
      const sub = await mkSub(e, a.key);
      const sub2 = await mkSub(e, b.key);
      const call = (k: string, kind: string, target: string) =>
        e.c.call('POST', `/tickets/${k}/relations`, { kind, target });
      expect((await call(a.key, 'depends_on', sub.key)).statusCode).toBe(422);
      expect((await call(sub.key, 'depends_on', sub2.key)).statusCode).toBe(422);
      const sibling = await mkSub(e, a.key);
      expect((await call(sibling.key, 'depends_on', sub.key)).statusCode).toBe(201);
      expect((await call(a.key, 'relates', b.key)).statusCode).toBe(201);
      expect((await call(a.key, 'relates', b.key)).statusCode).toBe(201);
      const c = await mkTicket(e);
      await e.c.post(`/tickets/${c.key}/actions/cancel`, { expected: exp(c) });
      expect((await call(a.key, 'depends_on', c.key)).statusCode).toBe(422);
      expect((await call(a.key, 'depends_on', 'SHOP-9999')).statusCode).toBe(422);
      expect(
        (await e.c.call('DELETE', `/tickets/${a.key}/relations/depends_on/SHOP-9999`)).statusCode,
      ).toBe(404);
      // 선행 취소로 멈춘 티켓은 의존 해제하면 다시 투입
      const d = await mkTicket(e);
      const pre = await mkTicket(e);
      expect((await call(d.key, 'depends_on', pre.key)).statusCode).toBe(201);
      setCols(e, d.id, { waiting_for: 'action', hold_reason: 'dependency_canceled' });
      setCols(e, pre.id, { status: 'canceled', resolution: 'canceled', completed_at: 1 });
      const rm = await e.c.call('DELETE', `/tickets/${d.key}/relations/depends_on/${pre.key}`);
      expect(rm.statusCode, rm.body).toBe(204);
      // 20개 상한
      const hub = await mkTicket(e);
      for (let i = 0; i < 20; i++) {
        const x = await mkTicket(e);
        expect((await call(hub.key, 'depends_on', x.key)).statusCode).toBe(201);
      }
      const over = await mkTicket(e);
      expect((await call(hub.key, 'depends_on', over.key)).statusCode).toBe(422);
    }));
});

describe('하위 티켓 분기', () => {
  it('상위 유형·종료·역할·의존 대상·진행 중 구현', () =>
    withEnv(async (e) => {
      const parent = await mkTicket(e);
      const add = (key: string, body: Record<string, unknown> = {}) =>
        e.c.post(`/tickets/${key}/subtasks`, { title: 't', description: 'd', ...body });
      expect((await add(parent.key, { persona: 'architect' })).statusCode).toBe(400);
      const other = await mkTicket(e);
      const osub = await mkSub(e, other.key);
      expect((await add(parent.key, { dependsOn: [osub.key] })).statusCode).toBe(422);
      expect((await add(parent.key, { dependsOn: [parent.key] })).statusCode).toBe(422);
      const first = await mkSub(e, parent.key);
      const withDep = await add(parent.key, { dependsOn: [first.key] });
      expect(withDep.statusCode, withDep.body).toBe(201);
      setCols(e, parent.id, { status: 'implementing' });
      const run = await add(parent.key, { changeFiles: ['x.ts'] });
      expect(run.statusCode).toBe(201);
      setCols(e, other.id, { type: 'release' });
      expect((await add(other.key)).statusCode).toBe(409);
      setCols(e, other.id, { type: 'issue' });
      await e.c.post(`/tickets/${other.key}/actions/cancel`, {
        expected: exp(getTicket(e.repo, other.id)!),
      });
      expect((await add(other.key)).statusCode).toBe(409);
    }));

  it('순서 변경: 착수한 항목·개수 불일치', () =>
    withEnv(async (e) => {
      const parent = await mkTicket(e);
      const s1 = await mkSub(e, parent.key);
      const s2 = await mkSub(e, parent.key);
      const s3 = await mkSub(e, parent.key);
      const put = async (ids: string[]) =>
        e.c.call(
          'PUT',
          `/tickets/${parent.key}/subtasks/order`,
          { ids },
          { 'if-match': await etagOf(e, parent.key) },
        );
      expect((await put([s1.id])).statusCode).toBe(400);
      expect((await put([s3.id, s2.id, s1.id])).statusCode, '').toBe(200);
      setCols(e, s1.id, { status: 'implementing' });
      expect((await put([s1.id, s2.id])).json().error.code).toBe('subtask_started');
      expect((await put([s2.id, s3.id, 'zzz'])).statusCode).toBe(400);
    }));
});

describe('동작 분기', () => {
  it('설정 티켓 취소·작업 없는 중지·실행 중 재계획·취소 미리보기', () =>
    withEnv(async (e) => {
      const t = await mkTicket(e);
      e.s.db.sqlite.prepare('DELETE FROM jobs WHERE ticket_id=?').run(t.id);
      const stop = await e.c.post(`/tickets/${t.key}/actions/stop`, { expected: exp(t) });
      expect(stop.statusCode).toBe(409);
      setCols(e, t.id, { type: 'setup', origin: 'system' });
      const sp = await e.c.call('GET', `/tickets/${t.key}/cancel-preview`);
      expect(sp.json()).toMatchObject({ cancelable: false });
      const cancel = await e.c.post(`/tickets/${t.key}/actions/cancel`, { expected: exp(t) });
      expect(cancel.json().error.code).toBe('use_wizard_cancel');
      setCols(e, t.id, { type: 'issue', origin: 'admin' });
      const t2 = await mkTicket(e);
      e.s.db.sqlite.prepare("UPDATE jobs SET state='running' WHERE ticket_id=?").run(t2.id);
      const rp = await e.c.post(`/tickets/${t2.key}/actions/replan`, { expected: exp(t2) });
      expect(rp.statusCode).toBe(409);
      const pv = await e.c.call('GET', `/tickets/${t2.key}/cancel-preview`);
      expect(pv.statusCode).toBe(200);
      for (const a of [
        'reanalyze',
        'restart_release',
        'complete_without_push',
        'keep_spec',
        'rewrite_spec',
        'complete_no_change',
        'start_implementation',
        'continue',
        'retry',
      ]) {
        const r = await e.c.post(`/tickets/${t2.key}/actions/${a}`, {
          expected: exp(t2),
          comment: 'c',
        });
        expect([200, 409]).toContain(r.statusCode);
      }
    }));

  it('플래그 생성·라벨만 변경·하위 역할 검증·설정 티켓 동작·한도 초과', () =>
    withEnv(async (e) => {
      const flagged = await mkTicket(e, { stopAfterPlan: true, alwaysApproveSpec: true });
      expect(getTicket(e.repo, flagged.id)?.stopAfterPlan).toBe(1);
      expect(getTicket(e.repo, flagged.id)?.alwaysApproveSpec).toBe(1);
      const lab = await patch(e, flagged.key, { labels: ['b', 'a'] });
      expect(lab.statusCode, lab.body).toBe(200);
      expect((await patch(e, flagged.key, { labels: ['a', 'b'] })).statusCode).toBe(200);

      const sub = await mkSub(e, flagged.key);
      setCols(e, sub.id, { persona: null });
      const same = await patch(e, sub.key, { persona: 'impl_backend' });
      expect(same.statusCode, same.body).toBe(200);
      const wrongType = await patch(e, flagged.key, { persona: 'impl_backend' });
      expect(wrongType.statusCode).toBeGreaterThanOrEqual(400);

      // 설정 티켓: 취소 동작 없음, 취소 미리보기는 마법사 안내
      const setup = createTicket(e.repo, {
        projectId: e.projectId,
        type: 'setup',
        title: '설정',
        description: '',
        origin: 'system',
      });
      const d = (await e.c.call('GET', `/tickets/${setup.key}`)).json<any>();
      expect(d.availableActions ?? d.actions ?? []).not.toContain('cancel');
      const pv = (await e.c.call('GET', `/tickets/${setup.key}/cancel-preview`)).json<any>();
      expect(pv.cancelable).toBe(false);

      // 하위 티켓 100개 제한, 의존 20개 제한
      for (let i = 0; i < 100; i++) {
        createTicket(e.repo, {
          projectId: e.projectId,
          type: 'subtask',
          parentId: flagged.id,
          title: `s${i}`,
          description: 'd',
          origin: 'admin',
          planOrder: i + 10,
        } as never);
      }
      const over = await e.c.post(`/tickets/${flagged.key}/subtasks`, {
        title: '초과',
        description: '설명',
      });
      expect(over.json().error.code).toBe('subtask_limit');
    }));
});
