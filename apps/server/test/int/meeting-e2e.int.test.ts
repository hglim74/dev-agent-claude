/* eslint-disable @typescript-eslint/no-explicit-any -- 응답 JSON을 느슨하게 읽는 시험 */
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { LightMyRequestResponse } from 'fastify';
import { describe, expect, it } from 'vitest';
import { ClaudeCliAdapter } from '../../src/adapters/ai/index.js';
import { FakeClock } from '../../src/adapters/host/clock.js';
import { SequentialIdGen } from '../../src/adapters/host/id-gen.js';
import { FakeNotifier } from '../../src/adapters/host/sd-notify.js';
import { SystemProcessTable } from '../../src/adapters/host/process-table.js';
import { SystemSpawner } from '../../src/adapters/process/spawn.js';
import type { ServerEnv } from '../../src/config/index.js';
import { openDb } from '../../src/db/client.js';
import { runMigrations } from '../../src/db/migrate.js';
import {
  createProject,
  listMeetingMessages,
  updateProjectStatus,
  type RepoDeps,
} from '../../src/db/repos/index.js';
import { EventBus } from '../../src/events/bus.js';
import type { ModuleLogger } from '../../src/logging/index.js';
import { MeetingService } from '../../src/workflows/meeting-service.js';
import { createAdminAccount } from '../../src/http/auth/account.js';
import { totpCode } from '../../src/http/auth/totp.js';
import { startServer, type RunningServer } from '../../src/main.js';
import { getTestRoot } from '../harness/test-root.js';

// DEV-36: 회의 흐름 종단 시험(가짜 claude 실제 프로세스, HTTP 경유).
// spec 16·17 매핑: ACC-MTG-1(방→발언→3역할→정리→승인→티켓), ACC-MTG-3(읽기 전용),
// ACC-MTG-5·6(승인 검증·멱등), ACC-MTG-11(비로그인 401·타 프로젝트 404·archived 쓰기 거부),
// TS-MTG(17) 중 3역할 순차·읽기 전용·로그인 없음 401.

const ORIGIN = 'https://dev.example.test';
const HOST = 'dev.example.test';
const PASSWORD = 'correct-horse-staple-9';
const fakeClaude = path.resolve(import.meta.dirname, '../fakes/bin/claude');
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

function resultLine(extra: Record<string, unknown>): string {
  return `${JSON.stringify({
    type: 'result',
    subtype: 'success',
    is_error: false,
    session_id: '00000000-0000-4000-8000-000000000001',
    num_turns: 1,
    total_cost_usd: 0.01,
    usage: { input_tokens: 10, output_tokens: 5 },
    ...extra,
  })}\n`;
}

interface Call {
  structured: unknown;
  writeFiles?: Record<string, string>;
}

const SUMMARY = {
  decisions: [{ text: 'OTP 로그인을 먼저 한다', evidence: [1] }],
  openIssues: [],
  actionItems: [
    {
      title: 'OTP 로그인 추가',
      description: '로그인에 OTP를 더한다',
      suggestedType: 'enhancement',
      suggestedPriority: 'high',
      evidence: [1],
    },
    {
      title: '결제 오류 수정',
      description: '결제 실패 처리',
      suggestedType: 'issue',
      suggestedPriority: 'high',
      evidence: [1],
    },
    {
      title: '환불 화면',
      description: '환불 화면 추가',
      suggestedType: null,
      suggestedPriority: 'medium',
      evidence: [1],
    },
  ],
};

const THREE_REPLIES: Call[] = [
  { structured: { reply: '기획 의견' } },
  { structured: { reply: '개발 의견' } },
  { structured: { reply: '품질 의견' } },
];

async function boot(calls: Call[]) {
  const root = path.join(getTestRoot().root, `meeting-e2e-${++n}`);
  mkdirSync(root, { recursive: true });
  const scenarioCalls = calls.map((c, i) => {
    const file = `r${i}.jsonl`;
    writeFileSync(
      path.join(root, file),
      resultLine({ result: '', structured_output: c.structured }),
    );
    return { result: file, ...(c.writeFiles ? { writeFiles: c.writeFiles } : {}) };
  });
  const scenario = path.join(root, 'scenario.json');
  writeFileSync(scenario, JSON.stringify({ calls: scenarioCalls }));
  const callLog = path.join(root, 'calls.jsonl');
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
  const ai = new ClaudeCliAdapter({
    spawner: new SystemSpawner(new SystemProcessTable()),
    clock,
    command: fakeClaude,
    baseEnv: {
      PATH: process.env.PATH ?? '',
      HOME: root,
      CLAUDE_FAKE_SCENARIO: scenario,
      CLAUDE_FAKE_LOG: callLog,
    },
    isRoot: false,
  });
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
    ai,
  });
  const repo = { db: s.db.db, clock, ids };
  await createAdminAccount(repo, { username: 'admin', password: PASSWORD });
  const mk = (slug: string, status: 'active' | 'archived' = 'active') => {
    const folder = path.join(root, 'projects', slug);
    mkdirSync(folder, { recursive: true });
    const p = createProject(repo, {
      slug,
      ticketPrefix: slug.toUpperCase(),
      name: slug,
      stack: 'node',
      folderPath: folder,
      createdVia: 'onboarding',
    });
    updateProjectStatus(repo, p.id, status);
    return { ...p, folder };
  };
  const c = new Client(s);
  await c.login(clock);
  return { s, c, mk, root, callLog };
}

async function waitFor(cond: () => Promise<boolean>, ms = 10000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error('조건을 기다리다 시간 초과');
    await new Promise((r) => setTimeout(r, 25));
  }
}

/** 방의 진행 중 응답이 모두 끝날 때까지(pending·streaming 없음) 기다린다. */
async function settled(c: Client, base: string, key: string, count: number): Promise<any[]> {
  let items: any[] = [];
  await waitFor(async () => {
    items = (await c.call('GET', `${base}/${key}/messages?order=asc&limit=100`)).json<any>().items;
    return (
      items.length >= count &&
      items.every(
        (m) => m.status !== 'pending' && m.status !== 'streaming' && m.status !== 'queued',
      )
    );
  });
  return items;
}

describe('미팅 종단 흐름(가짜 claude) [ACC-MTG-1]', () => {
  it('방 생성 → 발언 → 세 역할 답변 → 정리 → 관리자 확정 → 티켓 생성', async () => {
    const { s, c, mk, callLog } = await boot([...THREE_REPLIES, { structured: SUMMARY }]);
    try {
      const p = mk('shop');
      const base = `/projects/${p.slug}/meetings`;

      const created = await c.post(base, { title: '출시 전 점검', agenda: '' });
      expect(created.statusCode).toBe(201);
      const room = created.json<any>();
      expect(room.key).toBe('SHOP-M1');
      expect(room.status).toBe('open');

      const sent = await c.post(`${base}/${room.key}/messages`, {
        body: '로그인 기능을 추가하려 한다',
      });
      expect(sent.statusCode).toBe(201);

      // 관리자 1건 뒤 planner → dev → qa 순서로 done (생성 시스템 발언이 앞에 있을 수 있다)
      const msgs = await settled(c, base, room.key, 4);
      const talk = msgs.filter((m) => m.speaker !== 'system');
      expect(talk.map((m) => m.speaker)).toEqual(['admin', 'planner', 'dev', 'qa']);
      expect(talk.slice(1).map((m) => [m.status, m.body])).toEqual([
        ['done', '기획 의견'],
        ['done', '개발 의견'],
        ['done', '품질 의견'],
      ]);

      // 정리하기 → 항목 후보 3개
      const sum = await c.post(`${base}/${room.key}/summaries`);
      expect(sum.statusCode).toBe(202);
      let latest: any = null;
      await waitFor(async () => {
        const r = await c.call('GET', `${base}/${room.key}/summaries/latest`);
        if (r.statusCode !== 200) return false;
        latest = r.json<any>();
        return true;
      });
      const items = latest.actionItems ?? latest.items;
      expect(items).toHaveLength(3);
      expect(items.every((i: any) => i.state === 'candidate')).toBe(true);

      // 3개 중 2개 승인 → 티켓 정확히 2개, 나머지는 candidate
      const ok = (
        await c.post(`${base}/${room.key}/items/approve`, {
          items: [{ itemId: items[0].id }, { itemId: items[1].id }],
        })
      ).json<any>();
      expect(ok.results.map((r: any) => r.result)).toEqual(['created', 'created']);
      expect(ok.createdCount).toBe(2);
      const keys: string[] = ok.results.map((r: any) => r.ticket.key);
      expect(keys.every((k) => /^SHOP-\d+$/.test(k))).toBe(true);
      expect(new Set(keys).size).toBe(2);

      const third = (await c.call('GET', `${base}/${room.key}/items/${items[2].id}`)).json<any>();
      expect(third.state).toBe('candidate');
      const linked = (await c.call('GET', `${base}/${room.key}/items/${items[0].id}`)).json<any>();
      expect(linked.state).toBe('linked');

      // 티켓 상세: 미팅 출처, origin=admin
      const t = (await c.call('GET', `/tickets/${keys[0]}`)).json<any>();
      expect(t.origin).toBe('admin');
      expect(t.meeting?.meetingKey ?? t.meeting?.key).toBe('SHOP-M1');

      // 같은 항목 재승인은 중복 티켓 없이 already_linked (ACC-MTG-6 ①)
      const again = (
        await c.post(`${base}/${room.key}/items/approve`, { items: [{ itemId: items[0].id }] })
      ).json<any>();
      expect(again.results[0].result).toBe('already_linked');
      expect(again.createdCount ?? 0).toBe(0);

      // 같은 Idempotency-Key 재전송은 같은 응답을 재생해 티켓을 늘리지 않는다 (ACC-MTG-6 ③)
      const key = uuid();
      const body = { items: [{ itemId: items[2].id }] };
      const r1 = await c.call('POST', `${base}/${room.key}/items/approve`, body, {
        'idempotency-key': key,
      });
      const r2 = await c.call('POST', `${base}/${room.key}/items/approve`, body, {
        'idempotency-key': key,
      });
      expect(r1.statusCode).toBe(200);
      expect(r2.json<any>()).toEqual(r1.json<any>());
      const all = (await c.call('GET', `/tickets?projectId=${p.id}&limit=100`)).json<any>();
      expect(all.items).toHaveLength(3);

      // 미팅 run은 읽기 전용 도구만 쓴다 (ACC-MTG-3).
      // 승인으로 만든 티켓은 바로 분석 작업이 시작되므로, 프롬프트에 "작업 유형:"이 없는(jobKind=null) 미팅 run만 센다.
      const calls = readFileSync(callLog, 'utf8')
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l))
        .filter((l) => Array.isArray(l.args) && l.jobKind === null);
      expect(calls.length).toBe(4);
      for (const call of calls) {
        const i = call.args.indexOf('--allowedTools');
        expect(i).toBeGreaterThanOrEqual(0);
        expect(call.args[i + 1]).toBe('Read,Grep,Glob');
      }
    } finally {
      await s.stop();
    }
  });

  it('승인 검증: 편집 제목 반영, 121자·release 유형은 항목만 invalid, 선택 0개는 400 [ACC-MTG-5]', async () => {
    const { s, c, mk } = await boot([...THREE_REPLIES, { structured: SUMMARY }]);
    try {
      const p = mk('shop');
      const base = `/projects/${p.slug}/meetings`;
      const room = (await c.post(base, { title: 't' })).json<any>();
      await c.post(`${base}/${room.key}/messages`, { body: '논의' });
      await settled(c, base, room.key, 4);
      await c.post(`${base}/${room.key}/summaries`);
      let items: any[] = [];
      await waitFor(async () => {
        const r = await c.call('GET', `${base}/${room.key}/summaries/latest`);
        if (r.statusCode !== 200) return false;
        const b = r.json<any>();
        items = b.actionItems ?? b.items;
        return true;
      });
      const res = (
        await c.post(`${base}/${room.key}/items/approve`, {
          items: [
            { itemId: items[0].id, title: 'OTP 로그인 추가' },
            { itemId: items[1].id, title: 'x'.repeat(121) },
            { itemId: items[2].id, type: 'release' },
          ],
        })
      ).json<any>();
      expect(res.results.map((r: any) => r.result)).toEqual(['created', 'invalid', 'invalid']);
      const made = (await c.call('GET', `/tickets/${res.results[0].ticket.key}`)).json<any>();
      expect(made.title).toBe('OTP 로그인 추가');
      const zero = await c.post(`${base}/${room.key}/items/approve`, { items: [] });
      expect(zero.statusCode).toBe(400);
      expect(zero.json<any>().error.code).toBe('validation_failed');
    } finally {
      await s.stop();
    }
  });
});

describe('미팅 접근 통제 [ACC-MTG-11]', () => {
  it('비로그인 401, 타 프로젝트 방 404, 승인·발언 CSRF 없으면 403', async () => {
    const { s, c, mk } = await boot([]);
    try {
      const a = mk('alpha');
      const b = mk('beta');
      const base = `/projects/${a.slug}/meetings`;
      const room = (await c.post(base, { title: '비공개' })).json<any>();
      await c.post(`${base}/${room.key}/messages`, { body: '비밀 발언 내용' });

      const anon = new Client(s);
      for (const [m, u] of [
        ['GET', base],
        ['GET', `${base}/${room.key}`],
        ['GET', `${base}/${room.key}/messages`],
        ['POST', `${base}/${room.key}/messages`],
        ['POST', `${base}/${room.key}/summaries`],
        ['POST', `${base}/${room.key}/items/approve`],
      ] as const) {
        const r = await anon.call(m, u, m === 'POST' ? {} : undefined, {
          'idempotency-key': uuid(),
        });
        expect(r.statusCode, `${m} ${u}`).toBe(401);
        expect(r.body).not.toContain('비공개');
        expect(r.body).not.toContain('비밀 발언');
      }

      // 다른 프로젝트 경로에서는 키·ID 모두 404, 쓰기도 404이고 아무것도 저장되지 않는다
      const other = `/projects/${b.slug}/meetings`;
      for (const ref of [room.key, room.id]) {
        expect((await c.call('GET', `${other}/${ref}`)).statusCode).toBe(404);
        expect((await c.call('GET', `${other}/${ref}/messages`)).statusCode).toBe(404);
        expect((await c.post(`${other}/${ref}/messages`, { body: '침입' })).statusCode).toBe(404);
        expect((await c.post(`${other}/${ref}/summaries`)).statusCode).toBe(404);
        expect(
          (await c.post(`${other}/${ref}/items/approve`, { items: [{ itemId: 'x' }] })).statusCode,
        ).toBe(404);
      }
      const msgs = (await c.call('GET', `${base}/${room.key}/messages?order=asc`)).json<any>();
      expect(msgs.items.map((m: any) => m.body)).not.toContain('침입');
      expect((await c.call('GET', other)).json<any>().items).toHaveLength(0);

      // CSRF 토큰 없는 쓰기는 403
      const noCsrf = await c.post(
        `${base}/${room.key}/items/approve`,
        { items: [] },
        {
          'x-csrf-token': '',
        },
      );
      expect(noCsrf.statusCode).toBe(403);
    } finally {
      await s.stop();
    }
  });

  it('archived 프로젝트는 조회만 되고 방 생성·발언은 거부된다', async () => {
    const { s, c, mk } = await boot([]);
    try {
      const p = mk('old', 'archived');
      const base = `/projects/${p.slug}/meetings`;
      expect((await c.call('GET', base)).statusCode).toBe(200);
      const r = await c.post(base, { title: 'x' });
      expect(r.statusCode).toBe(409);
      expect((await c.call('GET', base)).json<any>().items).toHaveLength(0);
    } finally {
      await s.stop();
    }
  });
});

describe('미팅 읽기 전용 [ACC-MTG-3]', () => {
  it('응답 중 프로젝트 파일이 바뀌면 그 응답은 버려지고 failed가 된다', async () => {
    // HTTP 서버 기동은 폴더 변경 검사(snapshot)를 주입받지 않으므로 서비스에 직접 주입한다.
    const dir = path.join(getTestRoot().root, `meeting-e2e-ro-${++n}`);
    const project = path.join(dir, 'project');
    mkdirSync(project, { recursive: true });
    writeFileSync(path.join(project, 'README.md'), '원본');
    const calls: Call[] = [
      { structured: { reply: '기획 의견' }, writeFiles: { 'hack.txt': 'x' } },
      { structured: { reply: '개발 의견' } },
      { structured: { reply: '품질 의견' } },
    ];
    const scenarioCalls = calls.map((cl, i) => {
      writeFileSync(
        path.join(dir, `r${i}.jsonl`),
        resultLine({ result: '', structured_output: cl.structured }),
      );
      return { result: `r${i}.jsonl`, ...(cl.writeFiles ? { writeFiles: cl.writeFiles } : {}) };
    });
    writeFileSync(path.join(dir, 'scenario.json'), JSON.stringify({ calls: scenarioCalls }));
    const clock = new FakeClock(1000);
    const ai = new ClaudeCliAdapter({
      spawner: new SystemSpawner(new SystemProcessTable()),
      clock,
      command: fakeClaude,
      baseEnv: {
        PATH: process.env.PATH ?? '',
        HOME: dir,
        CLAUDE_FAKE_SCENARIO: path.join(dir, 'scenario.json'),
        CLAUDE_FAKE_LOG: path.join(dir, 'calls.jsonl'),
      },
      isRoot: false,
    });
    const h = openDb({ file: ':memory:' });
    await runMigrations(h);
    const repo: RepoDeps = { db: h.db, clock, ids: new SequentialIdGen() };
    const projectId = createProject(repo, {
      slug: 'shop',
      ticketPrefix: 'SHOP',
      name: 'Shop',
      stack: 'node',
      folderPath: project,
      status: 'active',
      createdVia: 'onboarding',
    }).id;
    const log = { fatal() {}, error() {}, warn() {}, info() {}, debug() {} } as ModuleLogger;
    const service = new MeetingService({
      repo,
      bus: new EventBus({ now: () => clock.now() }),
      ai,
      clock,
      log,
      logsRoot: path.join(dir, 'logs'),
      snapshot: async (cwd: string) =>
        readdirSync(cwd)
          .sort()
          .map((f) => `${f}:${readFileSync(path.join(cwd, f), 'utf8')}`)
          .join('\n'),
    });
    const room = service.createRoom(projectId, { title: 't', agenda: '' });
    service.postMessage(room.id, { body: '질문' });
    await service.idle();
    const msgs = listMeetingMessages(repo, room.id, { limit: 50 }).items;
    const planner = msgs.find((m) => m.speaker === 'planner');
    expect(planner?.status).toBe('failed');
    expect(planner?.body).not.toContain('기획 의견');
    // 쓰기를 시도한 응답만 실패하고 뒤 역할은 이어서 응답한다
    expect(msgs.find((m) => m.speaker === 'dev')?.status).toBe('done');
  });
});
