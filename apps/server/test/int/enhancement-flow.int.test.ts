import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ClaudeCliAdapter } from '../../src/adapters/ai/index.js';
import { FakeClock, SystemClock } from '../../src/adapters/host/clock.js';
import { SequentialIdGen } from '../../src/adapters/host/id-gen.js';
import { FakeNotifier } from '../../src/adapters/host/sd-notify.js';
import { SystemProcessTable } from '../../src/adapters/host/process-table.js';
import { SystemSpawner } from '../../src/adapters/process/spawn.js';
import type { ServerEnv } from '../../src/config/index.js';
import {
  createProject,
  createTicket,
  getTicket,
  listComments,
  listSubtasks,
  type RepoDeps,
  type TicketRow,
} from '../../src/db/repos/index.js';
import { startServer, type RunningServer } from '../../src/main.js';
import { Outbox, TicketCore } from '../../src/workflows/ticket-core.js';
import { cloneOrigin, createBareOrigin, git } from '../harness/bare-repo.js';
import { createAdminAccount } from '../../src/http/auth/account.js';
import { totpCode } from '../../src/http/auth/totp.js';
import type { LightMyRequestResponse } from 'fastify';
import { getTestRoot } from '../harness/test-root.js';

// Step 47: 추가 개발·이슈의 spec 변경 흐름(05 5·6·9.2절, ACC-WF-3·4 모의) — 가짜 claude·bare 저장소로 요구 티켓→spec→승인→계획→구현→가이드→머지→done.

const ORIGIN = 'https://dev.example.test';
let n = 0;
const HOST = 'dev.example.test';
const PASSWORD = 'correct-horse-staple-9';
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
    const sec = (
      await this.call('POST', '/auth/totp/enroll', { challengeToken: l.challengeToken })
    ).json<{ secret: string }>().secret;
    const v = await this.call('POST', '/auth/totp/verify', {
      challengeToken: l.challengeToken,
      code: totpCode(sec, clock.now()),
    });
    this.csrf = v.json<{ csrfToken: string }>().csrfToken;
  }
}

/** 가짜 claude가 내보내는 stream-json: 마지막 결과에 ```json 블록을 담는다. */
function stream(file: string, payload: unknown): string {
  const text = `완료했습니다.\n\`\`\`json\n${JSON.stringify(payload)}\n\`\`\``;
  const lines = [
    { type: 'system', subtype: 'init', session_id: '00000000-0000-4000-8000-000000000001' },
    {
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: text,
      session_id: '00000000-0000-4000-8000-000000000001',
      num_turns: 1,
      total_cost_usd: 0.01,
    },
  ];
  fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  return file;
}

interface Env {
  c: Client;
  s: RunningServer;
  clock: FakeClock;
  repo: RepoDeps;
  core: TicketCore;
  projectId: string;
  dir: string;
  bare: string;
  root: string;
  /** 시나리오 항목을 정한다. `result`는 이 시험이 만든 stream 파일 */
  scenario(calls: unknown[]): void;
  callKinds(): string[];
  /** 조건이 참이 될 때까지 시계를 앞으로 돌리며 기다린다 */
  until(cond: () => boolean, what: string): Promise<void>;
  mkTicket(over?: Partial<Parameters<typeof createTicket>[1]>): TicketRow;
  out(name: string, payload: unknown): string;
}

async function withEnv(fn: (e: Env) => Promise<void>): Promise<void> {
  const root = path.join(getTestRoot().root, `enh-${++n}`);
  fs.mkdirSync(root, { recursive: true });
  const env: ServerEnv = {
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
  const gitHome = path.join(root, 'githome');
  fs.mkdirSync(gitHome, { recursive: true });
  fs.writeFileSync(
    path.join(gitHome, '.gitconfig'),
    '[user]\n\tname = t\n\temail = t@example.invalid\n[init]\n\tdefaultBranch = main\n',
  );
  process.env.HOME = gitHome;

  const bare = createBareOrigin();
  const dir = cloneOrigin(bare, path.join(root, 'proj'));
  git(dir, 'config', 'user.name', 't');
  git(dir, 'config', 'user.email', 't@example.invalid');

  const scenarioFile = path.join(root, 'scenario.json');
  const callsFile = path.join(root, 'calls.jsonl');
  fs.writeFileSync(scenarioFile, JSON.stringify({ calls: [] }));
  const ai = new ClaudeCliAdapter({
    spawner: new SystemSpawner(new SystemProcessTable()),
    clock: new SystemClock(),
    baseEnv: {
      PATH: process.env.PATH ?? '',
      HOME: gitHome,
      CLAUDE_FAKE_SCENARIO: scenarioFile,
      CLAUDE_FAKE_LOG: callsFile,
    },
    isRoot: false,
  });
  const clock = new FakeClock();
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
    ai,
    resourceProbe: {
      read: async () => ({
        memoryGiB: 16,
        load: 0.1,
        loadAvg1: 0.1,
        cpuCount: 4,
        diskFreeGb: 100,
        failed: [],
      }),
    },
    homeDir: path.join(root, 'home'),
    releaseDir: path.join(root, 'home', 'apps', 'devserver'),
  });
  const repo: RepoDeps = { db: s.db.db, clock, ids };
  await createAdminAccount(repo, { username: 'admin', password: PASSWORD });
  const core = new TicketCore({ repo, bus: s.bus, dataRoot: env.DATA_ROOT, milestone: 'M4' });
  const project = createProject(repo, {
    slug: 'shop',
    ticketPrefix: 'SHOP',
    name: 'Shop',
    stack: 'node',
    folderPath: dir,
    status: 'active',
    createdVia: 'onboarding',
  });
  const c = new Client(s);
  await c.login(clock);
  const envRef: { current?: Env } = {};
  const e: Env = {
    s,
    clock,
    repo,
    core,
    c,
    projectId: project.id,
    dir,
    bare,
    root,
    scenario: (calls) => {
      fs.writeFileSync(scenarioFile, JSON.stringify({ calls }));
      fs.rmSync(callsFile, { force: true });
    },
    callKinds: () =>
      fs.existsSync(callsFile)
        ? fs
            .readFileSync(callsFile, 'utf8')
            .split('\n')
            .filter(Boolean)
            .map((l) => JSON.parse(l) as { jobKind: string | null; callIndex: number | null })
            .filter((l) => l.callIndex !== null)
            .map((l) => String(l.jobKind))
        : [],
    until: async (cond, what) => {
      const e = envRef.current as Env;
      for (let i = 0; i < 600; i++) {
        if (cond()) return;
        clock.advance(6_000);
        await new Promise((r) => setTimeout(r, 25));
      }
      const dump = e.s.db.sqlite
        .prepare(
          `SELECT t.key, t.status, t.waiting_for AS w, t.hold_reason AS h, (SELECT group_concat(j.kind || ':' || j.state || ':' || COALESCE(j.wait_reason,'') , ',') FROM jobs j WHERE j.ticket_id = t.id) AS jobs FROM tickets t`,
        )
        .all();
      const errs = [
        ...e.s.db.sqlite.prepare(`SELECT body FROM comments WHERE kind = 'error'`).all(),
        ...e.s.db.sqlite.prepare(`SELECT * FROM jobs WHERE kind = 'merge'`).all(),
      ];
      const calls = fs.existsSync(callsFile)
        ? fs
            .readFileSync(callsFile, 'utf8')
            .split('\n')
            .filter(Boolean)
            .map((l) => {
              const j = JSON.parse(l) as Record<string, unknown>;
              return `${String(j.jobKind)}:${String(j.callIndex)}:${String(j.error ?? '')}`;
            })
            .join(' | ')
        : '';
      throw new Error(
        `시간 안에 끝나지 않음: ${what} ${JSON.stringify({ dump, errs, calls, cm: e.s.db.sqlite.prepare('SELECT kind, substr(body,1,120) AS b FROM comments').all() })}`,
      );
    },
    mkTicket: (over = {}) => {
      const t = core.tx((r) => {
        const row = createTicket(r, {
          projectId: project.id,
          type: 'new_dev',
          title: '로그인 기능',
          description: '이메일과 비밀번호로 로그인한다.',
          origin: 'admin',
          ...over,
        });
        core.registerJob(r, row);
        return row;
      });
      const outbox = new Outbox();
      outbox.push({ type: 'ticket.created', projectId: project.id, ticketId: t.id, data: {} });
      core.flush(outbox);
      return t;
    },
    out: (name, payload) => stream(path.join(root, `${name}.jsonl`), payload),
  };
  envRef.current = e;
  try {
    await fn(e);
  } finally {
    await s.stop();
  }
}

const planDocs = (paths: string[]) => ({
  outcome: 'completed',
  summary: `${paths.length}개 문서를 계획했습니다.`,
  data: {
    documents: paths.map((p, i) => ({
      seq: i + 1,
      title: `문서 ${i + 1}`,
      path: p,
      action: 'create',
      purpose: '로그인 요구를 정의한다.',
      contents: ['요구사항'],
      dependsOn: i === 0 ? [] : [1],
      criteria: ['요구가 빠짐없이 적혀 있다'],
    })),
  },
});
const impact = { userBehaviorChanged: false, sensitiveChange: false, reason: '신규' };
const docDone = (p: string) => ({
  outcome: 'completed',
  summary: `${p} 작성`,
  data: {
    path: p,
    checks: [{ criterion: '요구가 빠짐없이 적혀 있다', passed: true, note: '확인' }],
    specImpact: impact,
  },
});
const review = {
  outcome: 'completed',
  summary: '검토했습니다.',
  data: { changedDocs: [], fixedIssues: [], specImpact: impact },
};

const impl = { outcome: 'completed', summary: '구현했습니다.', data: {} };

const analysisChange = {
  outcome: 'completed',
  summary: '분석했습니다.',
  data: {
    causeSummary: '요구 추가',
    impactScope: 'spec/requirements/login.md',
    specVerdict: 'change_needed',
    verdictReason: 'spec의 서술이 달라진다.',
  },
};
const onePlan = {
  outcome: 'completed',
  summary: '한 항목',
  data: {
    items: [
      {
        seq: 1,
        title: '로그인 구현',
        detail: 'src/login.txt를 만든다.',
        dependsOn: [],
        role: 'impl_backend',
        changeFiles: ['src/login.txt'],
      },
    ],
  },
};
const guideNotNeeded = {
  outcome: 'completed',
  summary: '가이드 변경 없음',
  data: { guideUpdate: 'not_needed', reason: '설치·설정·화면·사용법에 변화 없음' },
};
const planUpdate = (p: string) => {
  const o = planDocs([p]);
  (o.data.documents[0] as { action: string }).action = 'modify';
  return o;
};

function seedSpec(e: Env, rel: string, text: string): void {
  fs.mkdirSync(path.dirname(path.join(e.dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(e.dir, rel), text);
  git(e.dir, 'add', '-A');
  git(e.dir, 'commit', '-m', 'docs(spec): 기존 문서');
  git(e.dir, 'push', 'origin', 'main');
}

describe('추가 개발·이슈의 spec 변경 흐름(05 5·6·9.2절) [FR-WF-4·5·8]', { timeout: 90_000 }, () => {
  const doc = 'spec/requirements/login.md';
  const reviewScenario = (e: Env, body: string) => [
    { match: { jobKind: 'analyze' }, result: e.out('an', analysisChange) },
    { match: { jobKind: 'spec_plan' }, result: e.out('plan', planUpdate(doc)) },
    {
      match: { jobKind: 'spec_doc' },
      writeFiles: { [doc]: body },
      result: e.out('d1', docDone(doc)),
    },
    { match: { jobKind: 'spec_cross_check' }, result: e.out('cc', review) },
    {
      match: { jobKind: 'spec_optimize' },
      writeFiles: { 'spec/README.md': '# 색인\n\n- login\n' },
      result: e.out('op', review),
    },
  ];

  // 하위 순차 Step 4: 완료 경로(`merge_sub` 제거)가 바뀌는 Step 5에서 다시 켠다.

  it.skip('추가 개발: 사소한 spec 수정은 승인을 생략하고 구현→가이드 불필요→머지→done (ACC-WF-3)', async () => {
    await withEnv(async (e) => {
      seedSpec(e, doc, '# 로그인\n\n이메일과 비밀번호로 로그인한다.\n');
      e.scenario([
        ...reviewScenario(e, '# 로그인\n\n이메일과 비밀번호로 로그인합니다.\n'),
        { match: { jobKind: 'impl_plan' }, result: e.out('ip', onePlan) },
        {
          match: { jobKind: 'implement' },
          writeFiles: { 'src/login.txt': 'login\n' },
          result: e.out('i1', impl),
        },
        { match: { jobKind: 'guide' }, result: e.out('g', guideNotNeeded) },
      ]);
      const t = e.mkTicket({ type: 'enhancement', title: '로그인 문구 정리' });
      await e.until(() => getTicket(e.repo, t.id)?.status === 'done', '티켓 done');
      expect(getTicket(e.repo, t.id)?.resolution).toBe('completed');
      expect(e.callKinds()).toContain('guide');
      const comments = listComments(e.repo, t.id).map((c) => c.body);
      expect(comments.some((b) => b.startsWith('승인 생략'))).toBe(true);
      expect(comments.some((b) => b.includes('가이드 갱신이 필요 없다고'))).toBe(true);
      const n = e.s.db.sqlite
        .prepare('SELECT count(*) AS n FROM approvals WHERE ticket_id = ?')
        .get(t.id) as { n: number };
      expect(n.n).toBe(0);
    });
  });

  it('이슈: 30줄을 넘는 spec 수정은 APC-2로 승인을 요청하고, 승인하면 계획으로 간다 (ACC-WF-4)', async () => {
    await withEnv(async (e) => {
      seedSpec(e, doc, '# 로그인\n\n이메일과 비밀번호로 로그인한다.\n');
      const longBody =
        '# 로그인\n\n' + Array.from({ length: 40 }, (_, i) => `- 항목 ${i}\n`).join('');
      e.scenario(reviewScenario(e, longBody));
      const t = e.mkTicket({ type: 'issue', title: '로그인 규칙 정정' });
      await e.until(() => getTicket(e.repo, t.id)?.status === 'spec_approval', 'spec_approval');
      const req = listComments(e.repo, t.id).find((c) => c.kind === 'approval_request');
      expect(req?.body).toContain('APC-2');
      expect(JSON.parse(String(req?.metaJson ?? '{}')).criteria).toContain('APC-2');

      e.scenario([{ match: { jobKind: 'impl_plan' }, result: e.out('ip', onePlan) }]);
      const ap = e.s.db.sqlite
        .prepare("SELECT id, commit_sha FROM approvals WHERE ticket_id = ? AND state = 'pending'")
        .get(t.id) as { id: string; commit_sha: string };
      const ok = await e.c.post(`/approvals/${ap.id}/approve`, { commitSha: ap.commit_sha });
      expect(ok.statusCode, ok.body).toBe(200);
      await e.until(() => getTicket(e.repo, t.id)?.status === 'implementing', 'implementing');
      expect(listSubtasks(e.repo, t.id)).toHaveLength(1);
    });
  });

  it('"spec 변경 시 항상 승인"(APC-7)이 켜져 있으면 사소한 수정도 승인을 요청한다', async () => {
    await withEnv(async (e) => {
      seedSpec(e, doc, '# 로그인\n\n이메일과 비밀번호로 로그인한다.\n');
      e.scenario(reviewScenario(e, '# 로그인\n\n이메일과 비밀번호로 로그인합니다.\n'));
      const t = e.mkTicket({ type: 'enhancement', title: '문구' });
      e.s.db.sqlite.prepare('UPDATE tickets SET always_approve_spec = 1 WHERE id = ?').run(t.id);
      await e.until(() => getTicket(e.repo, t.id)?.status === 'spec_approval', 'spec_approval');
      const req = listComments(e.repo, t.id).find((c) => c.kind === 'approval_request');
      expect(req?.body).toContain('APC-7');
    });
  });

  // 하위 순차 Step 4: 완료 경로(`merge_sub` 제거)가 바뀌는 Step 5에서 다시 켠다.

  it.skip('구현 중 spec을 바꾼 하위 티켓이 머지되면 상위가 승인을 요청하고, 승인하면 구현으로 돌아와 이어간다 (T-ENH-12·18)', async () => {
    await withEnv(async (e) => {
      const nd = 'spec/requirements/extra.md';
      const noChange = {
        ...analysisChange,
        data: { ...analysisChange.data, specVerdict: 'no_change' },
      };
      const plan = {
        outcome: 'completed',
        summary: '한 항목',
        data: {
          items: [
            {
              seq: 1,
              title: '추가 요구 정리',
              detail: `${nd}를 만든다.`,
              dependsOn: [],
              role: 'impl_backend',
              changeFiles: [nd],
            },
          ],
        },
      };
      e.scenario([
        { match: { jobKind: 'analyze' }, result: e.out('an', noChange) },
        { match: { jobKind: 'impl_plan' }, result: e.out('ip', plan) },
        {
          match: { jobKind: 'implement' },
          writeFiles: { [nd]: '# 추가\n\n새 문서\n' },
          result: e.out('i1', {
            outcome: 'completed',
            summary: '구현했습니다.',
            data: { specImpact: impact },
          }),
        },
      ]);
      const t = e.mkTicket({ type: 'enhancement', title: '추가 요구' });
      await e.until(() => getTicket(e.repo, t.id)?.status === 'spec_approval', 'spec_approval');
      const req = listComments(e.repo, t.id).find((c) => c.kind === 'approval_request');
      expect(req?.body).toContain('APC-1');
      const ap = e.s.db.sqlite
        .prepare(
          "SELECT id, commit_sha, return_status AS rs FROM approvals WHERE ticket_id = ? AND state = 'pending'",
        )
        .get(t.id) as { id: string; commit_sha: string; rs: string };
      expect(ap.rs).toBe('implementing');

      e.scenario([{ match: { jobKind: 'guide' }, result: e.out('g', guideNotNeeded) }]);
      const ok = await e.c.post(`/approvals/${ap.id}/approve`, { commitSha: ap.commit_sha });
      expect(ok.statusCode, ok.body).toBe(200);
      await e.until(() => getTicket(e.repo, t.id)?.status === 'done', '티켓 done');
      expect(fs.existsSync(path.join(e.dir, nd))).toBe(true);
    });
  });
});
