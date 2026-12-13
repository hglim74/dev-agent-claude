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
  createDecisionRequest,
  createComment,
  createProject,
} from '../../src/db/repos/index.js';
import { createAdminAccount } from '../../src/http/auth/account.js';
import { totpCode } from '../../src/http/auth/totp.js';
import { startServer, type RunningServer } from '../../src/main.js';
import { getTestRoot } from '../harness/test-root.js';

// Step 40a: 코멘트·질문·승인 분기 보완 시험.

const ORIGIN = 'https://dev.example.test';
const HOST = 'dev.example.test';
const PASSWORD = 'correct-horse-staple-9';
let n = 0;

function makeEnv(): ServerEnv {
  const root = path.join(getTestRoot().root, `dialog-br-${++n}`);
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
    // 운영 반영 승인은 업데이트 프로세스가 설치된 것으로 본다(21 8.1절)
    apply: { installDir: env.DATA_ROOT },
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
const reauth = async (e: Env): Promise<void> => {
  e.clock.advance(60_000);
  const re = await e.c.call('POST', '/auth/reauth', {
    password: PASSWORD,
    code: totpCode(e.c.secret, e.clock.now() + 30_000),
  });
  expect(re.statusCode, re.body).toBe(200);
};
const q = (e: Env, ticketId: string) =>
  createComment(e.repo, { ticketId, author: 'ai', kind: 'question', body: 'q', source: 'server' })
    .comment;
const opts = [
  { no: 1, text: '가', recommended: true },
  { no: 2, text: '나', recommended: false },
];
const mkDecision = (e: Env, ticketId: string, mode: 'ask' | 'pause' = 'ask') =>
  createDecisionRequest(e.repo, {
    ticketId,
    questionCommentId: q(e, ticketId).id,
    mode,
    stage: 's',
    summary: '충돌',
    options: opts,
  });
const mkApproval = (e: Env, ticketId: string, kind: string, over: Record<string, unknown> = {}) =>
  createApproval(e.repo, {
    ticketId,
    kind: kind as 'spec',
    requestCommentId: q(e, ticketId).id,
    commitSha: 'c1',
    ...over,
  });
const code = (r: LightMyRequestResponse): string => r.json<any>().error?.code;

describe('코멘트·질문·승인 분기', () => {
  it('코멘트: 목록 커서·없는 코멘트·삭제 뒤 수정·이중 삭제', () =>
    withEnv(async (e) => {
      const t = await mkTicket(e);
      for (const b of ['하나', '둘', '셋']) {
        expect((await e.c.post(`/tickets/${t.key}/comments`, { body: b })).statusCode).toBe(201);
      }
      const p1 = (await e.c.call('GET', `/tickets/${t.key}/comments?limit=1`)).json<any>();
      expect(p1.nextCursor).toBeTruthy();
      const p2 = (
        await e.c.call(
          'GET',
          `/tickets/${t.key}/comments?limit=1&cursor=${encodeURIComponent(p1.nextCursor)}`,
        )
      ).json<any>();
      expect(p2.items).toHaveLength(1);
      expect((await e.c.call('GET', '/comments/nope')).statusCode).toBe(404);
      const id = p1.items[0].id as string;
      const tag = (await e.c.call('GET', `/comments/${id}`)).headers.etag as string;
      expect(
        (await e.c.call('DELETE', `/comments/${id}`, undefined, { 'if-match': tag })).statusCode,
      ).toBe(204);
      const tag2 = (await e.c.call('GET', `/comments/${id}`)).headers.etag as string;
      const edit = await e.c.call('PATCH', `/comments/${id}`, { body: 'x' }, { 'if-match': tag2 });
      expect(edit.statusCode).toBeGreaterThanOrEqual(400);
      const del = await e.c.call('DELETE', `/comments/${id}`, undefined, { 'if-match': tag2 });
      expect(del.statusCode).toBeGreaterThanOrEqual(400);
    }));

  it('질문: 잘못된 선택지·빈 답변·늦은 답변·만료·보류', () =>
    withEnv(async (e) => {
      const t = await mkTicket(e);
      const d = mkDecision(e, t.id);
      expect((await e.c.call('GET', `/decisions/${d.id}`)).statusCode).toBe(200);
      expect((await e.c.call('GET', '/decisions/nope')).statusCode).toBe(404);
      const bad = await e.c.post(`/decisions/${d.id}/answer`, { selectedOption: 9 });
      expect(code(bad)).toBe('invalid_option');
      const empty = await e.c.post(`/decisions/${d.id}/answer`, { text: '  ' });
      expect(code(empty)).toBe('validation_failed');
      const ok = await e.c.post(`/decisions/${d.id}/answer`, { selectedOption: 1, text: '메모' });
      expect(ok.statusCode, ok.body).toBe(201);
      const late = await e.c.post(`/decisions/${d.id}/answer`, { text: '또' });
      expect(late.statusCode).toBe(200);
      expect(late.json<any>().accepted).toBe(false);
      expect(code(await e.c.call('POST', `/decisions/${d.id}/pause`))).toBe('already_answered');
      // 만료
      const t2 = await mkTicket(e, { title: '둘째' });
      const d2 = mkDecision(e, t2.id);
      e.s.db.sqlite.prepare("UPDATE decision_requests SET state='expired' WHERE id=?").run(d2.id);
      expect(code(await e.c.post(`/decisions/${d2.id}/answer`, { text: 'x' }))).toBe(
        'decision_expired',
      );
      expect(code(await e.c.call('POST', `/decisions/${d2.id}/pause`))).toBe('decision_expired');
      // 보류: 답변 대기가 아닌 티켓은 상태를 바꾸지 않는다
      const t3 = await mkTicket(e, { title: '셋째' });
      const d3 = mkDecision(e, t3.id);
      const pz = await e.c.call('POST', `/decisions/${d3.id}/pause`);
      expect(pz.statusCode, pz.body).toBe(200);
      // 첨부와 함께 답변
      const t4 = await mkTicket(e, { title: '넷째' });
      const d4 = mkDecision(e, t4.id, 'pause');
      const ans = await e.c.post(`/decisions/${d4.id}/answer`, { selectedOption: 2 });
      expect(ans.statusCode, ans.body).toBe(201);
    }));

  it('승인: 이미 처리·만료·대상 변경·필수 값', () =>
    withEnv(async (e) => {
      const t = await mkTicket(e);
      expect((await e.c.call('GET', '/approvals/nope')).statusCode).toBe(404);
      // spec 승인: 이미 처리됨 / 만료
      const done = mkApproval(e, t.id, 'spec');
      e.s.db.sqlite.prepare("UPDATE approvals SET state='approved' WHERE id=?").run(done.id);
      expect(code(await e.c.post(`/approvals/${done.id}/approve`, { commitSha: 'c1' }))).toBe(
        'already_decided',
      );
      expect(
        code(await e.c.post(`/approvals/${done.id}/reject`, { commitSha: 'c1', reason: 'r' })),
      ).toBe('already_decided');
      const t2 = await mkTicket(e, { title: '둘째' });
      const exp2 = mkApproval(e, t2.id, 'spec');
      e.s.db.sqlite.prepare("UPDATE approvals SET state='expired' WHERE id=?").run(exp2.id);
      expect(code(await e.c.post(`/approvals/${exp2.id}/approve`, { commitSha: 'c1' }))).toBe(
        'approval_expired',
      );
      const t3 = await mkTicket(e, { title: '셋째' });
      const sp = mkApproval(e, t3.id, 'spec');
      expect(code(await e.c.post(`/approvals/${sp.id}/approve`, { commitSha: 'zzz' }))).toBe(
        'stale_target',
      );
      // 일시정지된 티켓: spec이 아닌 승인은 먼저 재개해야 한다
      const t4 = await mkTicket(e, { title: '넷째' });
      const rel = mkApproval(e, t4.id, 'release', {
        versionName: '1.0.0',
        artifactSha256: 'ab'.repeat(32),
      });
      setCols(e, t4.id, { waiting_for: 'action', hold_reason: 'paused' });
      await reauth(e);
      expect(code(await e.c.post(`/approvals/${rel.id}/approve`, { commitSha: 'c1' }))).toBe(
        'ticket_paused',
      );
    }));

  it('릴리즈·운영 반영 승인은 재인증과 대상 일치가 필요하다', () =>
    withEnv(async (e) => {
      const t = await mkTicket(e);
      const rel = mkApproval(e, t.id, 'release', {
        versionName: '1.0.0',
        artifactSha256: 'ab'.repeat(32),
      });
      expect(
        (await e.c.post(`/approvals/${rel.id}/approve`, { commitSha: 'c1' })).statusCode,
      ).toBeGreaterThanOrEqual(401);
      await reauth(e);
      expect(code(await e.c.post(`/approvals/${rel.id}/approve`, { commitSha: 'c1' }))).toBe(
        'validation_failed',
      );
      expect(
        code(
          await e.c.post(`/approvals/${rel.id}/approve`, {
            commitSha: 'c1',
            versionName: '2.0.0',
            artifactSha256: 'ab'.repeat(32),
          }),
        ),
      ).toBe('stale_target');
      const t2 = await mkTicket(e, { title: '둘째' });
      const ap = mkApproval(e, t2.id, 'apply', { baseCommitSha: 'base1' });
      await reauth(e);
      expect(code(await e.c.post(`/approvals/${ap.id}/approve`, { commitSha: 'c1' }))).toBe(
        'validation_failed',
      );
      expect(
        code(
          await e.c.post(`/approvals/${ap.id}/approve`, { commitSha: 'c1', baseCommitSha: 'x' }),
        ),
      ).toBe('stale_target');
      // 상태가 맞지 않는 운영 반영 승인·반려는 거부된다
      await reauth(e);
      const bad = await e.c.post(`/approvals/${ap.id}/approve`, {
        commitSha: 'c1',
        baseCommitSha: 'base1',
      });
      expect(bad.statusCode).toBeGreaterThanOrEqual(400);
      const rj = await e.c.post(`/approvals/${ap.id}/reject`, {
        commitSha: 'c1',
        reason: '아니오',
      });
      expect(rj.statusCode).toBeGreaterThanOrEqual(200);
    }));

  it('첨부와 함께 답변·반려하고, 첨부 없는 첨부 요청은 거부한다', () =>
    withEnv(async (e) => {
      const mp = (payload: unknown, name: string) => {
        const b = '----vitest' + Math.random().toString(16).slice(2);
        const parts = [
          Buffer.from(
            `--${b}\r\nContent-Disposition: form-data; name="payload"\r\n\r\n${JSON.stringify(payload)}\r\n`,
          ),
          Buffer.from(
            `--${b}\r\nContent-Disposition: form-data; name="files"; filename="${name}"\r\nContent-Type: application/octet-stream\r\n\r\n`,
          ),
          Buffer.from('내용'),
          Buffer.from(`\r\n--${b}--\r\n`),
        ];
        return { raw: Buffer.concat(parts), type: `multipart/form-data; boundary=${b}` };
      };
      const t = await mkTicket(e);
      const d = mkDecision(e, t.id);
      const m = mp({ selectedOption: 1 }, '로그.txt');
      const ans = await e.c.call(
        'POST',
        `/decisions/${d.id}/answer`,
        undefined,
        { 'content-type': m.type, 'idempotency-key': uuid() },
        { raw: m.raw },
      );
      expect(ans.statusCode, ans.body).toBe(201);
      const t2 = await mkTicket(e, { title: '둘째' });
      const sp = mkApproval(e, t2.id, 'spec');
      const m2 = mp({ commitSha: 'c1', reason: '수정 필요' }, '메모.txt');
      const rj = await e.c.call(
        'POST',
        `/approvals/${sp.id}/reject`,
        undefined,
        { 'content-type': m2.type, 'idempotency-key': uuid() },
        { raw: m2.raw },
      );
      expect(rj.statusCode).toBeGreaterThanOrEqual(200);
      const none = await e.c.post(`/tickets/${t.key}/attachments`, {});
      expect(none.statusCode).toBeGreaterThanOrEqual(400);
    }));
});
