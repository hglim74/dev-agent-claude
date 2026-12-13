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
  addSpecApproval,
  createProject,
  createTicket,
  getTicket,
  getTicketBranch,
  listComments,
  listRunsByTicket,
  setSetting,
  type RepoDeps,
  type TicketRow,
} from '../../src/db/repos/index.js';
import { startServer, type RunningServer } from '../../src/main.js';
import {
  inheritSpecApproval,
  isBlobApproved,
  supersedeOnDefaultChange,
} from '../../src/workflows/spec/approval.js';
import { Outbox, TicketCore } from '../../src/workflows/ticket-core.js';
import { cloneOrigin, createBareOrigin, git } from '../harness/bare-repo.js';
import { createAdminAccount } from '../../src/http/auth/account.js';
import { totpCode } from '../../src/http/auth/totp.js';
import type { LightMyRequestResponse } from 'fastify';
import { getTestRoot } from '../harness/test-root.js';

// Step 42: spec 생성 4단계와 승인·반려(06 5·8절, 05 4절, ACC-TKT-3) — 가짜 claude·bare 저장소.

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
  const root = path.join(getTestRoot().root, `spec-gen-${++n}`);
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
      throw new Error(`시간 안에 끝나지 않음: ${what} ${JSON.stringify({ dump, errs })}`);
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

describe('spec 생성 4단계와 승인·반려(06 5·8절) [FR-SPEC-6·11]', { timeout: 60_000 }, () => {
  it('계획→문서별 작성→충돌 검사→최적화→승인 요청→반려→재작업→승인 (ACC-TKT-3)', async () => {
    await withEnv(async (e) => {
      const a = 'spec/requirements/login.md';
      const b = 'spec/design/login-api.md';
      e.scenario([
        { match: { jobKind: 'spec_plan' }, result: e.out('plan', planDocs([a, b])) },
        {
          match: { jobKind: 'spec_doc' },
          writeFiles: { [a]: '# 로그인\n\n본문\n' },
          result: e.out('d1', docDone(a)),
        },
        {
          match: { jobKind: 'spec_doc' },
          writeFiles: { [b]: '# 로그인 API\n\n본문\n' },
          result: e.out('d2', docDone(b)),
        },
        { match: { jobKind: 'spec_cross_check' }, result: e.out('cc', review) },
        {
          match: { jobKind: 'spec_optimize' },
          writeFiles: { 'spec/README.md': '# 색인\n\n- login\n' },
          result: e.out('op', review),
        },
      ]);
      const t = e.mkTicket();
      await e.until(() => getTicket(e.repo, t.id)?.status === 'spec_approval', 'spec_approval');
      const waiting = getTicket(e.repo, t.id) as TicketRow;
      expect(waiting.waitingFor).toBe('approval');
      // 4단계가 순서대로 실행됐고, 승인 전에는 구현 계획 run이 없다
      expect(e.callKinds()).toEqual([
        'spec_plan',
        'spec_doc',
        'spec_doc',
        'spec_cross_check',
        'spec_optimize',
      ]);
      // 페르소나: 설계 문서는 architect, 그 밖은 spec_writer
      const personas = listRunsByTicket(e.repo, t.id).map((r) => r.persona);
      expect(personas).toEqual([
        'spec_writer',
        'spec_writer',
        'architect',
        'reviewer_tester',
        'tech_writer',
      ]);
      // 문서별 commit과 진행 코멘트
      const subjects = git(
        e.dir,
        'log',
        '--format=%s',
        `main..${getTicketBranch(e.repo, t.id)?.branchName}`,
      )
        .trim()
        .split('\n');
      expect(subjects.filter((s) => s.startsWith('docs(spec):'))).toHaveLength(3);
      const bodies = listComments(e.repo, t.id).map((c) => c.body);
      expect(bodies.some((x) => x.startsWith('문서 2/2 작성 완료: spec/design/login-api.md'))).toBe(
        true,
      );
      // 승인 요청: 문서 2개(README 제외), commit 해시
      const ap1 = e.s.db.sqlite
        .prepare("SELECT * FROM approvals WHERE ticket_id = ? AND state = 'pending'")
        .get(t.id) as { id: string; commit_sha: string };
      const docs1 = e.s.db.sqlite
        .prepare('SELECT path FROM approval_documents WHERE approval_id = ? ORDER BY path')
        .all(ap1.id) as { path: string }[];
      expect(docs1.map((d) => d.path)).toEqual([b, a]);
      expect(e.s.db.sqlite.prepare('SELECT count(*) AS c FROM spec_approvals').get()).toEqual({
        c: 0,
      });

      // 반려 → 재작업(① 계획부터, 고칠 문서만) → 새 승인 요청
      e.scenario([
        { match: { jobKind: 'spec_plan' }, result: e.out('plan2', planDocs([a])) },
        {
          match: { jobKind: 'spec_doc' },
          writeFiles: { [a]: '# 로그인\n\n본문 수정\n' },
          result: e.out('d3', docDone(a)),
        },
        { match: { jobKind: 'spec_cross_check' }, result: e.out('cc2', review) },
        { match: { jobKind: 'spec_optimize' }, result: e.out('op2', review) },
      ]);
      const rej = await e.c.post(`/approvals/${ap1.id}/reject`, {
        commitSha: ap1.commit_sha,
        reason: '잠금 정책을 추가하세요.',
      });
      expect(rej.statusCode, rej.body).toBe(200);
      await e.until(
        () =>
          (
            e.s.db.sqlite
              .prepare(
                "SELECT count(*) AS c FROM approvals WHERE ticket_id = ? AND state = 'pending'",
              )
              .get(t.id) as { c: number }
          ).c === 1,
        '새 승인 요청',
      );
      expect(e.callKinds()).toEqual(['spec_plan', 'spec_doc', 'spec_cross_check', 'spec_optimize']);
      expect(getTicket(e.repo, t.id)?.specRejected).toBe(1);
      expect(
        e.s.db.sqlite
          .prepare("SELECT count(*) AS c FROM approvals WHERE ticket_id = ? AND state = 'rejected'")
          .get(t.id),
      ).toEqual({ c: 1 });
      const ap2 = e.s.db.sqlite
        .prepare("SELECT * FROM approvals WHERE ticket_id = ? AND state = 'pending'")
        .get(t.id) as { id: string; commit_sha: string };
      expect(ap2.commit_sha).not.toBe(ap1.commit_sha);

      // 승인 → spec_approvals에 경로+blob 기록, `planning`으로, 구현 계획 작업 등록
      e.scenario([]);
      const ok = await e.c.post(`/approvals/${ap2.id}/approve`, { commitSha: ap2.commit_sha });
      expect(ok.statusCode, ok.body).toBe(200);
      const rec = e.s.db.sqlite
        .prepare(
          'SELECT path, blob_sha, basis, ticket_id, approval_id FROM spec_approvals ORDER BY path',
        )
        .all() as {
        path: string;
        blob_sha: string;
        basis: string;
        ticket_id: string;
        approval_id: string;
      }[];
      expect(rec.map((r) => r.path)).toEqual([b, a]);
      expect(
        rec.every((r) => r.basis === 'ticket' && r.ticket_id === t.id && r.approval_id === ap2.id),
      ).toBe(true);
      const blobA = git(
        e.dir,
        'rev-parse',
        `${getTicketBranch(e.repo, t.id)?.branchName}:${a}`,
      ).trim();
      expect(rec.find((r) => r.path === a)?.blob_sha).toBe(blobA);
      expect(getTicket(e.repo, t.id)?.status).toBe('planning');
    });
  });

  it('충돌 검사·최적화를 설정으로 끄면 생략하고 바로 승인 요청 (T-NEW-03)', async () => {
    await withEnv(async (e) => {
      const a = 'spec/requirements/login.md';
      setSetting(e.repo, { scope: 'project', projectId: e.projectId }, 'specCrossCheck', false);
      setSetting(e.repo, { scope: 'project', projectId: e.projectId }, 'specOptimize', false);
      e.scenario([
        { match: { jobKind: 'spec_plan' }, result: e.out('plan', planDocs([a])) },
        {
          match: { jobKind: 'spec_doc' },
          writeFiles: { [a]: '# 로그인\n\n본문\n' },
          result: e.out('d1', docDone(a)),
        },
      ]);
      const t = e.mkTicket();
      await e.until(() => getTicket(e.repo, t.id)?.status === 'spec_approval', 'spec_approval');
      expect(e.callKinds()).toEqual(['spec_plan', 'spec_doc']);
      expect(listComments(e.repo, t.id).some((c) => c.body.includes('생략'))).toBe(true);
    });
  });

  it('계획 검증 실패(순환·범위 밖 경로)는 같은 세션에 재요청한다 (INH-10·11)', async () => {
    await withEnv(async (e) => {
      const a = 'spec/requirements/login.md';
      const cyc = planDocs([a, 'spec/requirements/b.md']);
      (cyc.data.documents[0] as { dependsOn: number[] }).dependsOn = [2];
      e.scenario([
        { match: { jobKind: 'spec_plan' }, result: e.out('plan1', cyc) },
        { match: { jobKind: 'spec_plan' }, result: e.out('plan2', planDocs([a])) },
        {
          match: { jobKind: 'spec_doc' },
          writeFiles: { [a]: '# 로그인\n\n본문\n' },
          result: e.out('d1', docDone(a)),
        },
        { match: { jobKind: 'spec_cross_check' }, result: e.out('cc', review) },
        {
          match: { jobKind: 'spec_optimize' },
          writeFiles: { 'spec/README.md': '# 색인\n' },
          result: e.out('op', review),
        },
      ]);
      const t = e.mkTicket();
      await e.until(() => getTicket(e.repo, t.id)?.status === 'spec_approval', 'spec_approval');
      expect(e.callKinds().slice(0, 2)).toEqual(['spec_plan', 'spec_plan']);
    });
  });

  it('승인 승계·무효화: 직전 내용이 승인일 때만 inherited, 기본 브랜치 내용이 바뀌면 이전 blob 무효 (06 8.2·8.4)', async () => {
    await withEnv(async (e) => {
      const t = e.mkTicket();
      const base = { projectId: e.projectId, path: 'spec/x.md', commitSha: 'c1', ticketId: t.id };
      // 직전 내용이 승인 기록 없음 → 승계하지 않는다
      expect(
        inheritSpecApproval(e.repo, {
          ...base,
          previousBlobSha: 'b0',
          blobSha: 'b1',
          reason: '오타',
        }),
      ).toBeNull();
      addSpecApproval(e.repo, {
        ...base,
        blobSha: 'b1',
        basis: 'ticket',
        reason: null,
        approvalId: null,
        approvedBy: null,
      });
      const inh = inheritSpecApproval(e.repo, {
        ...base,
        previousBlobSha: 'b1',
        blobSha: 'b2',
        reason: '오타 수정',
      });
      expect(inh?.basis).toBe('inherited');
      expect(isBlobApproved(e.repo, e.projectId, 'spec/x.md', 'b2')).toBe(true);
      // 이미 승인된 내용이면 새 기록을 만들지 않는다
      expect(
        inheritSpecApproval(e.repo, {
          ...base,
          previousBlobSha: 'b1',
          blobSha: 'b2',
          reason: '다시',
        })?.id,
      ).toBe(inh?.id);
      // 기본 브랜치가 b2가 되면 b1의 기록만 무효화
      expect(supersedeOnDefaultChange(e.repo, e.projectId, 'spec/x.md', 'b2')).toBe(1);
      expect(isBlobApproved(e.repo, e.projectId, 'spec/x.md', 'b1')).toBe(false);
      expect(isBlobApproved(e.repo, e.projectId, 'spec/x.md', 'b2')).toBe(true);
    });
  });
});
