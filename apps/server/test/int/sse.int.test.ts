import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { FakeClock } from '../../src/adapters/host/clock.js';
import { SequentialIdGen } from '../../src/adapters/host/id-gen.js';
import { FakeNotifier } from '../../src/adapters/host/sd-notify.js';
import type { ServerEnv } from '../../src/config/index.js';
import { createProject, createTicket, revokeUserSessions } from '../../src/db/repos/index.js';
import { purgeExpired } from '../../src/db/repos/retention.js';
import { createAdminAccount } from '../../src/http/auth/account.js';
import { totpCode } from '../../src/http/auth/totp.js';
import type { SseTimers } from '../../src/http/sse/channel.js';
import { NoopSupervisor } from '../../src/lifecycle.js';
import { startServer, type RunningServer } from '../../src/main.js';
import { getTestRoot } from '../harness/test-root.js';

// Step 14: SSE 상태 이벤트(12 10.1·10.2절)와 실행 로그 스트림(10.3절). 실제 루프백 소켓으로 시험한다.

const ORIGIN = 'https://dev.example.test';
const HOST = 'dev.example.test';
const PASSWORD = 'correct-horse-staple-9';
let n = 0;

function makeEnv(): ServerEnv {
  const root = path.join(getTestRoot().root, `sse-int-${++n}`);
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

/** 수동으로 흘리는 타이머: `advance(ms)`가 주기를 채운 콜백을 부른다. */
class ManualTimers implements SseTimers {
  private readonly items: Array<{ ms: number; acc: number; fn: () => void; on: boolean }> = [];
  every(ms: number, fn: () => void): () => void {
    const it = { ms, acc: 0, fn, on: true };
    this.items.push(it);
    return () => {
      it.on = false;
    };
  }
  advance(ms: number): void {
    for (const it of this.items) {
      if (!it.on) continue;
      it.acc += ms;
      while (it.on && it.acc >= it.ms) {
        it.acc -= it.ms;
        it.fn();
      }
    }
  }
  get active(): number {
    return this.items.filter((i) => i.on).length;
  }
}

interface Frame {
  id?: string;
  event?: string;
  data?: string;
  comment?: string;
}

class Sse {
  text = '';
  frames: Frame[] = [];
  status = 0;
  headers: http.IncomingHttpHeaders = {};
  ended = false;
  private waiters: Array<() => void> = [];
  private req!: http.ClientRequest;
  private body = '';

  static open(e: Env, urlPath: string, headers: Record<string, string> = {}): Promise<Sse> {
    const s = new Sse();
    return new Promise((resolve, reject) => {
      s.req = http.request(
        `${e.s.url}/api/v1${urlPath}`,
        { headers: { host: HOST, 'x-forwarded-for': '10.0.0.1', cookie: e.cookie, ...headers } },
        (res) => {
          s.status = res.statusCode ?? 0;
          s.headers = res.headers;
          res.setEncoding('utf8');
          res.on('data', (c: string) => {
            s.text += c;
            s.parse(c);
            s.notify();
          });
          res.on('end', () => {
            s.ended = true;
            s.notify();
          });
          res.on('error', () => {
            s.ended = true;
            s.notify();
          });
          resolve(s);
        },
      );
      s.req.on('error', reject);
      s.req.end();
    });
  }

  private parse(chunk: string): void {
    this.body += chunk;
    for (;;) {
      const i = this.body.indexOf('\n\n');
      if (i < 0) return;
      const block = this.body.slice(0, i);
      this.body = this.body.slice(i + 2);
      const f: Frame = {};
      for (const line of block.split('\n')) {
        if (line.startsWith(': ')) f.comment = line.slice(2);
        else if (line.startsWith('id: ')) f.id = line.slice(4);
        else if (line.startsWith('event: ')) f.event = line.slice(7);
        else if (line.startsWith('data: ')) f.data = (f.data ? `${f.data}\n` : '') + line.slice(6);
      }
      this.frames.push(f);
    }
  }

  private notify(): void {
    for (const w of this.waiters.splice(0)) w();
  }

  async until(pred: () => boolean, ms = 10_000): Promise<void> {
    const deadline = Date.now() + ms;
    while (!pred()) {
      if (Date.now() > deadline) throw new Error(`시간 초과: ${JSON.stringify(this.frames)}`);
      await new Promise<void>((r) => {
        this.waiters.push(r);
        setTimeout(r, 25);
      });
    }
  }

  events(): Frame[] {
    return this.frames.filter((f) => f.event);
  }

  close(): void {
    this.req.destroy();
  }
}

interface Env {
  s: RunningServer;
  clock: FakeClock;
  timers: ManualTimers;
  repo: { db: RunningServer['db']['db']; clock: FakeClock; ids: SequentialIdGen };
  projectId: string;
  userId: string;
  dataRoot: string;
  cookie: string;
}

async function withEnv(fn: (e: Env) => Promise<void>): Promise<void> {
  const clock = new FakeClock();
  const ids = new SequentialIdGen();
  const timers = new ManualTimers();
  const env = makeEnv();
  const s = await startServer({
    env,
    port: 0,
    clock,
    ids,
    notifier: new FakeNotifier(),
    dbFile: ':memory:',
    watchdogMs: null,
    // 큐는 이 시험의 관심사가 아니고, 며칠씩 시계를 돌리면 5초 배정 타이머가 수십만 번 돈다
    supervisor: new NoopSupervisor(),
    masterKey: Buffer.alloc(32, 9),
    milestone: 'M4',
    sseTimers: timers,
  });
  try {
    const repo = { db: s.db.db, clock, ids };
    const admin = await createAdminAccount(repo, { username: 'admin', password: PASSWORD });
    const project = createProject(repo, {
      slug: 'shop',
      ticketPrefix: 'SHOP',
      name: 'Shop',
      stack: 'node',
      folderPath: path.join(env.DATA_ROOT, '..', 'proj'),
      status: 'active',
      createdVia: 'onboarding',
    });
    const cookies = new Map<string, string>();
    const call = async (url: string, payload: unknown, extra: Record<string, string> = {}) => {
      const res = await s.app.inject({
        method: 'POST',
        url: `/api/v1${url}`,
        headers: {
          host: HOST,
          origin: ORIGIN,
          'x-forwarded-for': '10.0.0.1',
          ...(cookies.size ? { cookie: [...cookies].map(([k, v]) => `${k}=${v}`).join('; ') } : {}),
          ...extra,
        },
        payload: payload as object,
      });
      const raw = res.headers['set-cookie'];
      for (const ck of Array.isArray(raw) ? raw : raw ? [raw] : []) {
        const [pair = ''] = ck.split(';');
        const i = pair.indexOf('=');
        cookies.set(pair.slice(0, i), pair.slice(i + 1));
      }
      return res;
    };
    const l = (await call('/auth/login', { username: 'admin', password: PASSWORD })).json<{
      challengeToken: string;
    }>();
    const sec = (await call('/auth/totp/enroll', { challengeToken: l.challengeToken })).json<{
      secret: string;
    }>().secret;
    await call('/auth/totp/verify', {
      challengeToken: l.challengeToken,
      code: totpCode(sec, clock.now()),
    });
    await fn({
      s,
      clock,
      timers,
      repo,
      projectId: project.id,
      userId: admin.id,
      dataRoot: env.DATA_ROOT,
      cookie: [...cookies].map(([k, v]) => `${k}=${v}`).join('; '),
    });
  } finally {
    await s.stop();
  }
}

describe('GET /events (Step 14) [NFR-9·10]', () => {
  it('인증 필요, SSE 헤더·retry·heartbeat 25초', () =>
    withEnv(async (e) => {
      const anon = await e.s.app.inject({ url: '/api/v1/events', headers: { host: HOST } });
      expect(anon.statusCode).toBe(401);

      const sse = await Sse.open(e, '/events');
      expect(sse.status).toBe(200);
      expect(sse.headers['content-type']).toContain('text/event-stream');
      expect(sse.headers['x-accel-buffering']).toBe('no');
      expect(String(sse.headers['cache-control'])).toContain('no-transform');
      await sse.until(() => sse.text.includes('retry: 3000'));

      e.timers.advance(24_999);
      expect(sse.frames.some((f) => f.comment === 'ping')).toBe(false);
      e.timers.advance(1);
      await sse.until(() => sse.frames.some((f) => f.comment === 'ping'));
      sse.close();
    }));

  it('발행한 이벤트가 id·event·data 형식으로 전달되고 DB events에 남는다', () =>
    withEnv(async (e) => {
      const sse = await Sse.open(e, '/events');
      await sse.until(() => sse.text.includes('retry:'));
      const ev = e.s.bus.publish({
        type: 'ticket.updated',
        projectId: e.projectId,
        ticketId: 'T1',
        data: { changed: ['status'] },
      });
      await sse.until(() => sse.events().length === 1);
      const f = sse.events()[0];
      expect(f).toMatchObject({ id: String(ev.id), event: 'ticket.updated' });
      expect(JSON.parse(f?.data ?? '{}')).toEqual({
        projectId: e.projectId,
        ticketId: 'T1',
        at: e.clock.now(),
        data: { changed: ['status'] },
      });
      const rows = e.s.db.sqlite.prepare('SELECT id, type, payload_json FROM events').all();
      expect(rows).toEqual([
        { id: ev.id, type: 'ticket.updated', payload_json: '{"changed":["status"]}' },
      ]);
      sse.close();
    }));

  it('Last-Event-ID 재연결은 누락 없이 순서대로 재생하고 이어서 실시간으로 보낸다', () =>
    withEnv(async (e) => {
      for (let i = 1; i <= 5; i++) e.s.bus.publish({ type: `e${i}` });
      const sse = await Sse.open(e, '/events', { 'last-event-id': '2' });
      await sse.until(() => sse.events().length === 3);
      expect(sse.events().map((f) => f.event)).toEqual(['e3', 'e4', 'e5']);
      e.s.bus.publish({ type: 'e6' });
      await sse.until(() => sse.events().length === 4);
      expect(sse.events().map((f) => f.id)).toEqual(['3', '4', '5', '6']);
      sse.close();

      // 질의 lastEventId(최초 연결용). 헤더가 있으면 헤더가 우선한다.
      const viaQuery = await Sse.open(e, '/events?lastEventId=5');
      await viaQuery.until(() => viaQuery.events().length === 1);
      expect(viaQuery.events()[0]?.event).toBe('e6');
      viaQuery.close();
      const both = await Sse.open(e, '/events?lastEventId=0', { 'last-event-id': '5' });
      await both.until(() => both.events().length === 1);
      expect(both.events()[0]?.event).toBe('e6');
      both.close();
    }));

  it('최신보다 큰 번호·숫자가 아닌 번호는 reset(unknown_id), 24시간 지난 번호는 reset(expired)', () =>
    withEnv(async (e) => {
      e.s.bus.publish({ type: 'a' });
      e.s.bus.publish({ type: 'b' });
      const unknown = await Sse.open(e, '/events', { 'last-event-id': '9999' });
      await unknown.until(() => unknown.events().length === 1);
      expect(unknown.events()[0]).toMatchObject({ event: 'reset', id: '2' });
      expect(JSON.parse(unknown.events()[0]?.data ?? '{}')).toEqual({ reason: 'unknown_id' });
      unknown.close();

      const junk = await Sse.open(e, '/events', { 'last-event-id': 'abc' });
      await junk.until(() => junk.events().length === 1);
      expect(junk.events()[0]?.event).toBe('reset');
      junk.close();

      e.clock.advance(25 * 3600_000);
      e.s.bus.publish({ type: 'c' }); // id 3(보관 중)
      purgeExpired(e.repo); // 1·2는 24시간이 지나 삭제
      const expired = await Sse.open(e, '/events', { 'last-event-id': '1' });
      await expired.until(() => expired.events().length === 1);
      expect(expired.events()[0]?.event).toBe('reset');
      expect(JSON.parse(expired.events()[0]?.data ?? '{}')).toEqual({ reason: 'expired' });
      expired.close();

      // 삭제되지 않은 첫 이벤트 바로 앞 번호는 재생할 수 있다.
      const ok = await Sse.open(e, '/events', { 'last-event-id': '2' });
      await ok.until(() => ok.events().length === 1);
      expect(ok.events()[0]).toMatchObject({ event: 'c', id: '3' });
      ok.close();
    }));

  it('프로젝트·티켓 필터: ticketId는 하위 티켓의 이벤트를 포함한다', () =>
    withEnv(async (e) => {
      const mk = (title: string, parentId?: string) =>
        createTicket(e.repo, {
          projectId: e.projectId,
          type: parentId ? 'subtask' : 'issue',
          title,
          origin: parentId ? 'plan' : 'admin',
          parentId: parentId ?? null,
          planOrder: parentId ? 1 : null,
        });
      const parent = mk('부모');
      const child = mk('자식', parent.id);
      const other = mk('다른 티켓');
      const byTicket = await Sse.open(e, `/events?ticketId=${parent.id}`);
      const byProject = await Sse.open(e, `/events?projectId=${e.projectId}`);
      await byTicket.until(() => byTicket.text.includes('retry:'));
      await byProject.until(() => byProject.text.includes('retry:'));
      e.s.bus.publish({ type: 'p', projectId: e.projectId, ticketId: parent.id });
      e.s.bus.publish({ type: 'c', projectId: e.projectId, ticketId: child.id });
      e.s.bus.publish({ type: 'o', projectId: e.projectId, ticketId: other.id });
      e.s.bus.publish({ type: 'sys' });
      e.s.bus.publish({ type: 'foreign', projectId: 'OTHER', ticketId: 'X' });
      e.s.bus.publish({ type: 'end' });
      await byProject.until(() => byProject.events().some((f) => f.event === 'end'));
      await byTicket.until(() => byTicket.events().length >= 2);
      await new Promise((r) => setTimeout(r, 50));
      expect(byTicket.events().map((f) => f.event)).toEqual(['p', 'c']);
      expect(byProject.events().map((f) => f.event)).toEqual(['p', 'c', 'o', 'sys', 'end']);
      byTicket.close();
      byProject.close();
    }));

  it('이벤트 데이터의 비밀값은 마스킹된다(SEC-32)', () =>
    withEnv(async (e) => {
      const sse = await Sse.open(e, '/events');
      await sse.until(() => sse.text.includes('retry:'));
      e.s.bus.publish({ type: 'x', data: { note: 'token ghp_abcdefghijklmnopqrstuvwxyz0123' } });
      await sse.until(() => sse.events().length === 1);
      expect(sse.events()[0]?.data).not.toContain('ghp_');
      expect(sse.events()[0]?.data).toContain('***');
      sse.close();
    }));

  it('세션당 동시 연결 10개를 넘으면 429 too_many_streams, 닫으면 다시 열 수 있다', () =>
    withEnv(async (e) => {
      const open: Sse[] = [];
      for (let i = 0; i < 10; i++) open.push(await Sse.open(e, '/events'));
      const over = await e.s.app.inject({
        url: '/api/v1/events',
        headers: { host: HOST, cookie: e.cookie },
      });
      expect(over.statusCode).toBe(429);
      expect(over.json().error.code).toBe('too_many_streams');
      open[0]?.close();
      await open[0]?.until(() => open[0]?.ended === true);
      for (let i = 0; i < 40; i++) {
        const r = await Sse.open(e, '/events').catch(() => null);
        if (r && r.status === 200) {
          open.push(r);
          break;
        }
        r?.close();
        await new Promise((res) => setTimeout(res, 25));
      }
      expect(open.length).toBe(11);
      for (const s of open) s.close();
    }));

  it('세션이 폐기되면 60초 안에 연결을 끊는다(SEC-3)', () =>
    withEnv(async (e) => {
      const sse = await Sse.open(e, '/events');
      await sse.until(() => sse.text.includes('retry:'));
      e.timers.advance(15_000);
      expect(sse.ended).toBe(false);
      revokeUserSessions(e.repo, e.userId);
      e.timers.advance(15_000);
      await sse.until(() => sse.ended);
    }));

  it('GET 응답마다 X-Last-Event-ID로 조회 시점의 최신 이벤트 번호를 준다', () =>
    withEnv(async (e) => {
      e.s.bus.publish({ type: 'a' });
      e.s.bus.publish({ type: 'b' });
      const res = await e.s.app.inject({
        url: '/api/v1/tickets',
        headers: { host: HOST, cookie: e.cookie },
      });
      expect(res.headers['x-last-event-id']).toBe('2');
    }));
});

describe('실행 로그 스트림(Step 14) [NFR-9·10]', () => {
  function insertRun(e: Env, status: string, logDir: string): string {
    const sqlite = e.s.db.sqlite;
    sqlite.pragma('foreign_keys = OFF');
    const id = `RUN${++n}`;
    sqlite
      .prepare(
        `INSERT INTO runs (id, job_id, project_id, ticket_id, session_id, attempt_no, status, persona,
           config_json, input_json, log_dir, started_at)
         VALUES (?, 'J', ?, 'T', 'S', 1, ?, 'impl_general', '{}', '{}', ?, 1)`,
      )
      .run(id, e.projectId, status, logDir);
    sqlite.pragma('foreign_keys = ON');
    return id;
  }
  function setRunStatus(e: Env, id: string, status: string, exit: number): void {
    e.s.db.sqlite.prepare('UPDATE runs SET status=?, exit_code=? WHERE id=?').run(status, exit, id);
  }
  const line = (o: unknown): string => `${JSON.stringify(o)}\n`;
  const assistant = (text: string): string =>
    line({ type: 'assistant', message: { content: [{ type: 'text', text }] } });

  it('진행 중 run: 꼬리 200개를 보내고, 추가 출력을 이어 보내고, 끝나면 log.end 후 닫는다', () =>
    withEnv(async (e) => {
      const rel = 'logs/runs/r1';
      const dir = path.join(e.dataRoot, rel);
      fs.mkdirSync(dir, { recursive: true });
      const streamFile = path.join(dir, 'stream.jsonl');
      let body = '';
      for (let i = 1; i <= 250; i++) body += assistant(`m${i}`);
      fs.writeFileSync(streamFile, body);
      const id = insertRun(e, 'running', rel);

      const sse = await Sse.open(e, `/runs/${id}/stream`);
      expect(sse.status).toBe(200);
      await sse.until(() => sse.events().length === 200);
      const first = JSON.parse(sse.events()[0]?.data ?? '{}');
      expect(first).toMatchObject({ kind: 'text', text: 'm51', toolName: null, truncated: false });
      expect(sse.events()[0]?.event).toBe('log.entry');

      // 쓰는 도중의 반쪽 줄은 보내지 않는다.
      const next = assistant('m251');
      fs.appendFileSync(streamFile, next.slice(0, 10));
      e.timers.advance(500);
      await new Promise((r) => setTimeout(r, 80));
      expect(sse.events().length).toBe(200);
      fs.appendFileSync(streamFile, next.slice(10));
      fs.appendFileSync(
        streamFile,
        line({
          type: 'assistant',
          message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'ls' } }] },
        }),
      );
      fs.writeFileSync(path.join(dir, 'stderr.log'), 'warn: x\n');
      await sse.until(() => {
        e.timers.advance(500);
        return sse.events().length === 203;
      });
      const tail = sse
        .events()
        .slice(200)
        .map((f) => JSON.parse(f.data ?? '{}'));
      expect(tail.map((t) => t.kind)).toEqual(['text', 'tool', 'stderr']);
      expect(tail[1]).toMatchObject({ toolName: 'Bash', text: '{"command":"ls"}' });

      setRunStatus(e, id, 'succeeded', 0);
      await sse.until(() => {
        e.timers.advance(500);
        return sse.ended;
      });
      const last = sse.events().at(-1);
      expect(last?.event).toBe('log.end');
      expect(JSON.parse(last?.data ?? '{}')).toEqual({ status: 'succeeded', exitCode: 0 });
    }));

  it('Last-Event-ID(바이트 위치)로 이어 받으면 중복·누락이 없다', () =>
    withEnv(async (e) => {
      const rel = 'logs/runs/r2';
      const dir = path.join(e.dataRoot, rel);
      fs.mkdirSync(dir, { recursive: true });
      const streamFile = path.join(dir, 'stream.jsonl');
      fs.writeFileSync(streamFile, assistant('a') + assistant('b') + assistant('c'));
      fs.writeFileSync(path.join(dir, 'stderr.log'), '');
      const id = insertRun(e, 'running', rel);

      const s1 = await Sse.open(e, `/runs/${id}/stream`);
      await s1.until(() => s1.events().length === 3);
      const resumeId = s1.events()[1]?.id ?? '';
      expect(resumeId).toMatch(/^\d+\.0$/);
      s1.close();

      fs.appendFileSync(streamFile, assistant('d'));
      const s2 = await Sse.open(e, `/runs/${id}/stream`, { 'last-event-id': resumeId });
      await s2.until(() => s2.events().length === 2);
      expect(s2.events().map((f) => JSON.parse(f.data ?? '{}').text)).toEqual(['c', 'd']);
      s2.close();
    }));

  it('끝난 run은 남은 항목을 보낸 뒤 log.end로 닫고, 마지막 반쪽 줄도 보낸다', () =>
    withEnv(async (e) => {
      const rel = 'logs/runs/r3';
      const dir = path.join(e.dataRoot, rel);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'stream.jsonl'), assistant('끝') + 'plain tail');
      const id = insertRun(e, 'failed', rel);
      setRunStatus(e, id, 'failed', 1);
      const sse = await Sse.open(e, `/runs/${id}/stream`);
      await sse.until(() => sse.ended);
      const evs = sse.events();
      expect(evs.map((f) => f.event)).toEqual(['log.entry', 'log.entry', 'log.end']);
      expect(JSON.parse(evs[1]?.data ?? '{}')).toMatchObject({
        kind: 'output',
        text: 'plain tail',
      });
      expect(JSON.parse(evs[2]?.data ?? '{}')).toEqual({ status: 'failed', exitCode: 1 });
    }));

  it('text는 8,000자에서 자르고 truncated, 비밀값은 마스킹, 로그가 지워진 끝난 run은 410', () =>
    withEnv(async (e) => {
      const rel = 'logs/runs/r4';
      const dir = path.join(e.dataRoot, rel);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, 'stream.jsonl'),
        assistant('x'.repeat(9000)) + assistant('key ghp_abcdefghijklmnopqrstuvwxyz0123'),
      );
      const id = insertRun(e, 'succeeded', rel);
      const sse = await Sse.open(e, `/runs/${id}/stream`);
      await sse.until(() => sse.ended);
      const [a, b] = sse.events().map((f) => JSON.parse(f.data ?? '{}'));
      expect(a.text).toHaveLength(8000);
      expect(a.truncated).toBe(true);
      expect(b.text).not.toContain('ghp_');

      const gone = insertRun(e, 'succeeded', 'logs/runs/missing');
      const r = await e.s.app.inject({
        url: `/api/v1/runs/${gone}/stream`,
        headers: { host: HOST, cookie: e.cookie },
      });
      expect(r.statusCode).toBe(410);
      expect(r.json().error.code).toBe('log_expired');
      const nf = await e.s.app.inject({
        url: '/api/v1/runs/nope/stream',
        headers: { host: HOST, cookie: e.cookie },
      });
      expect(nf.statusCode).toBe(404);
    }));

  it('dataRoot 밖을 가리키는 log_dir은 읽지 않는다', () =>
    withEnv(async (e) => {
      const id = insertRun(e, 'succeeded', '../../etc');
      const r = await e.s.app.inject({
        url: `/api/v1/runs/${id}/stream`,
        headers: { host: HOST, cookie: e.cookie },
      });
      expect(r.statusCode).toBe(410);
    }));

  it('명령 실행 로그: 정수 위치 id, 출력 항목, 끝나면 log.end', () =>
    withEnv(async (e) => {
      const rel = 'logs/commands/c1.log';
      fs.mkdirSync(path.join(e.dataRoot, 'logs/commands'), { recursive: true });
      fs.writeFileSync(path.join(e.dataRoot, rel), 'line1\nline2\n');
      const sqlite = e.s.db.sqlite;
      sqlite.pragma('foreign_keys = OFF');
      sqlite
        .prepare(
          `INSERT INTO command_runs (id, job_id, kind, command, status, exit_code, log_path, started_at)
           VALUES ('C1', 'J', 'verify', 'npm test', 'failed', 1, ?, 1)`,
        )
        .run(rel);
      sqlite.pragma('foreign_keys = ON');
      const sse = await Sse.open(e, '/command-runs/C1/stream');
      await sse.until(() => sse.ended);
      expect(sse.events().map((f) => f.event)).toEqual(['log.entry', 'log.entry', 'log.end']);
      expect(sse.events()[0]?.id).toBe('6');
      expect(sse.events()[1]?.id).toBe('12');
      const resumed = await Sse.open(e, '/command-runs/C1/stream', { 'last-event-id': '6' });
      await resumed.until(() => resumed.ended);
      expect(resumed.events().map((f) => f.event)).toEqual(['log.entry', 'log.end']);
    }));
});
