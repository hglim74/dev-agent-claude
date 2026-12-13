/* eslint-disable @typescript-eslint/no-explicit-any -- 응답 JSON을 느슨하게 읽는 시험 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { LightMyRequestResponse } from 'fastify';
import { describe, expect, it } from 'vitest';
import { FakeClock, SystemClock } from '../../src/adapters/host/clock.js';
import { ClaudeCliAdapter } from '../../src/adapters/ai/index.js';
import { SystemProcessTable } from '../../src/adapters/host/process-table.js';
import { SystemSpawner } from '../../src/adapters/process/spawn.js';
import { SequentialIdGen } from '../../src/adapters/host/id-gen.js';
import { FakeNotifier } from '../../src/adapters/host/sd-notify.js';
import type { GhCli } from '../../src/adapters/git/index.js';
import type { GitResult } from '../../src/adapters/git/git-cli.js';
import { FakeLockProbe } from '../../src/adapters/process/flock.js';
import type { ServerEnv } from '../../src/config/index.js';
import { listProjects } from '../../src/db/repos/index.js';
import { createAdminAccount } from '../../src/http/auth/account.js';
import { totpCode } from '../../src/http/auth/totp.js';
import { startServer, type RunningServer } from '../../src/main.js';
import { getTestRoot } from '../harness/test-root.js';

// Step 27: 온보딩 마법사(03 4·5절, 12 4.2절, 05 8.2절) — 중단·재개·취소 통합 시험(가짜 claude·gh).

const ORIGIN = 'https://dev.example.test';
const HOST = 'dev.example.test';
const PASSWORD = 'correct-horse-staple-9';
let n = 0;
let keyN = 0;
const uuid = (): string => `00000000-0000-4000-8000-${String(++keyN).padStart(12, '0')}`;

const gitInit = (dir: string): void => {
  fs.mkdirSync(dir, { recursive: true });
  const g = (...a: string[]) => execFileSync('git', ['-C', dir, ...a], { stdio: 'ignore' });
  g('init', '-q', '-b', 'main');
  g(
    '-c',
    'user.name=t',
    '-c',
    'user.email=t@example.invalid',
    'commit',
    '-q',
    '--allow-empty',
    '-m',
    'i',
  );
};

class FakeGh implements GhCli {
  calls: string[][] = [];
  repos = new Set<string>();
  failCreate: string | null = null;
  constructor(private readonly bareRoot: string) {}
  async run(cwd: string, args: readonly string[]): Promise<GitResult> {
    this.calls.push([...args]);
    const ok = (stdout = ''): GitResult => ({ code: 0, stdout, stderr: '', timedOut: false });
    const bad = (stderr: string): GitResult => ({ code: 1, stdout: '', stderr, timedOut: false });
    if (args[0] === 'auth') return ok('Token scopes: repo, delete_repo');
    if (args[0] === 'repo' && args[1] === 'view') {
      return this.repos.has(String(args[2]))
        ? ok('{"name":"x"}')
        : bad('Could not resolve to a Repository');
    }
    if (args[0] === 'repo' && args[1] === 'create') {
      if (this.failCreate) return bad(this.failCreate);
      const name = String(args[2]);
      if (this.repos.has(name)) return bad('Name already exists on this account');
      const bare = path.join(this.bareRoot, `${name.replace('/', '__')}.git`);
      execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bare]);
      execFileSync('git', ['-C', cwd, 'remote', 'add', 'origin', bare]);
      this.repos.add(name);
      return ok();
    }
    if (args[0] === 'repo' && args[1] === 'delete') {
      this.repos.delete(String(args[2]));
      return ok();
    }
    return ok();
  }
}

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
  /** `If-Match`를 현재 ETag로 채워 PATCH */
  async patch(url: string, payload: unknown, etag?: string) {
    const tag = etag ?? (await this.call('GET', url)).headers.etag;
    return this.call('PATCH', url, payload, { 'if-match': String(tag) });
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

interface Env {
  s: RunningServer;
  clock: FakeClock;
  repo: { db: RunningServer['db']['db']; clock: FakeClock; ids: SequentialIdGen };
  c: Client;
  gh: FakeGh;
  scenario(calls: unknown[]): void;
  callLog(): any[];
  locks: FakeLockProbe;
  root: string;
  dataRoot: string;
  sysRepo: string;
  projectsRoot: string;
  home: string;
  /** 시험용 프로젝트 폴더(허용 루트 안) */
  mkFolder(name: string): string;
  reauth(): Promise<void>;
}

async function withEnv(
  fn: (e: Env) => Promise<void>,
  o: { systemRepo?: boolean } = { systemRepo: true },
): Promise<void> {
  const root = path.join(getTestRoot().root, `onboarding-int-${++n}`);
  const home = path.join(root, 'home');
  const projectsRoot = path.join(home, 'project');
  const dataRoot = path.join(root, 'data');
  const sysRepo = path.join(projectsRoot, 'dev-agent-claude');
  fs.mkdirSync(projectsRoot, { recursive: true });
  if (o.systemRepo) gitInit(sysRepo);
  const env: ServerEnv = {
    PORT: 8720,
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
  const clock = new FakeClock();
  const ids = new SequentialIdGen();
  fs.mkdirSync(path.join(root, 'bare'), { recursive: true });
  const gh = new FakeGh(path.join(root, 'bare'));
  const scenarioFile = path.join(root, 'scenario.json');
  const callsFile = path.join(root, 'calls.jsonl');
  fs.writeFileSync(scenarioFile, JSON.stringify({ calls: [] }));
  const gitHome = path.join(root, 'githome');
  fs.mkdirSync(gitHome, { recursive: true });
  fs.writeFileSync(
    path.join(gitHome, '.gitconfig'),
    '[user]\n\tname = t\n\temail = t@example.invalid\n[init]\n\tdefaultBranch = main\n',
  );
  process.env.HOME = gitHome;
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
  const locks = new FakeLockProbe();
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
    gh,
    ai,
    lockProbe: locks,
    homeDir: home,
    releaseDir: path.join(home, 'apps', 'devserver'),
  });
  const repo = { db: s.db.db, clock, ids };
  await createAdminAccount(repo, { username: 'admin', password: PASSWORD });
  const c = new Client(s);
  await c.login(clock);
  const e: Env = {
    s,
    clock,
    repo,
    c,
    gh,
    scenario: (calls) => {
      fs.writeFileSync(scenarioFile, JSON.stringify({ calls }));
      fs.rmSync(callsFile, { force: true });
    },
    callLog: () =>
      fs.existsSync(callsFile)
        ? fs
            .readFileSync(callsFile, 'utf8')
            .split('\n')
            .filter(Boolean)
            .map((l) => JSON.parse(l))
        : [],
    locks,
    root,
    dataRoot,
    sysRepo,
    projectsRoot,
    home,
    mkFolder: (name) => {
      const d = path.join(projectsRoot, name);
      gitInit(d);
      return d;
    },
    reauth: async () => {
      const re = await c.call('POST', '/auth/reauth', {
        password: PASSWORD,
        code: totpCode(c.secret, clock.now() + 30_000),
      });
      expect(re.statusCode, re.body).toBe(200);
    },
  };
  try {
    await fn(e);
  } finally {
    await s.stop();
  }
}

const fixtures = path.resolve(import.meta.dirname, '../fixtures');
const BASIC = {
  name: 'Shop App',
  slug: 'shop-app',
  description: '쇼핑 앱',
  stack: 'node',
  ticketPrefix: 'SHOP',
};
const INIT = { productDescription: '쇼핑몰 주문과 결제를 관리하는 Node.js 서비스를 만든다.' };

const waitStep = async (e: Env, slug: string, key: string): Promise<any> => {
  for (let i = 0; i < 200; i++) {
    const w = (await e.c.call('GET', `/projects/${slug}/wizard`)).json<any>();
    const st = w.steps.find((s: any) => s.stepKey === key);
    if (st.state !== 'running') return st;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('단계가 끝나지 않음');
};

const initOk = [
  {
    match: { jobKind: 'claude_init' },
    writeFiles: { 'CLAUDE.md': '# Shop App\n\n쇼핑몰 서비스 지침\n' },
    result: path.join(fixtures, 'claude-init.jsonl'),
  },
];

describe('온보딩 마법사(03 4절, 12 4.2절) [FR-PRJ-1~19]', () => {
  it('1단계: setup 프로젝트와 설정 티켓을 만들고, 중복 slug·접두어·비어 있지 않은 폴더를 거부한다', () =>
    withEnv(async (e) => {
      const r = await e.c.post('/onboarding', BASIC);
      expect(r.statusCode, r.body).toBe(201);
      const b = r.json<any>();
      expect(b.project).toMatchObject({
        slug: 'shop-app',
        status: 'setup',
        createdVia: 'onboarding',
      });
      expect(b.setupTicket.key).toBe('SHOP-1');
      expect(b.steps.find((s: any) => s.stepKey === 'basic').state).toBe('done');
      expect(
        (await e.c.post('/onboarding', { ...BASIC, ticketPrefix: 'OTHR' })).json<any>().error.code,
      ).toBe('slug_taken');
      expect(
        (await e.c.post('/onboarding', { ...BASIC, slug: 'other' })).json<any>().error.code,
      ).toBe('prefix_taken');
      fs.mkdirSync(path.join(e.projectsRoot, 'full'));
      fs.writeFileSync(path.join(e.projectsRoot, 'full', 'x'), 'x');
      const full = await e.c.post('/onboarding', { ...BASIC, slug: 'full', ticketPrefix: 'FULL' });
      expect(full.json<any>().error.code).toBe('folder_not_empty');
      const bad = await e.c.post('/onboarding', { ...BASIC, slug: 'Bad_Slug' });
      expect(bad.statusCode).toBe(400);
    }));

  it('단계 순서를 지키고, 미리보기는 아무것도 쓰지 않는다', () =>
    withEnv(async (e) => {
      await e.c.post('/onboarding', BASIC);
      const pv = (
        await e.c.call('GET', '/projects/shop-app/wizard/preview?step=folder')
      ).json<any>();
      expect(pv.files.map((f: any) => f.path)).toContain('CLAUDE.md');
      expect(fs.existsSync(path.join(e.projectsRoot, 'shop-app'))).toBe(false);
      const r = await e.c.post('/projects/shop-app/wizard/steps/github/run', {
        input: { owner: 'me', name: 'shop-app' },
      });
      expect(r.json<any>().error.code).toBe('step_order');
      const fin = await e.c.post('/projects/shop-app/wizard/finish');
      expect(fin.json<any>().error.code).toBe('step_order');
      const skip = await e.c.post('/projects/shop-app/wizard/steps/folder/skip');
      expect(skip.json<any>().error.code).toBe('step_not_skippable');
    }));

  it('전체 흐름: 폴더 → claude 초기화 → GitHub → 설정 → 완료(active, 설정 티켓 done)', () =>
    withEnv(async (e) => {
      e.scenario(initOk);
      await e.c.post('/onboarding', BASIC);
      const dir = path.join(e.projectsRoot, 'shop-app');
      const f = await e.c.post('/projects/shop-app/wizard/steps/folder/run', { input: {} });
      expect(f.statusCode, f.body).toBe(200);
      expect(fs.readFileSync(path.join(dir, 'decisions.md'), 'utf8')).toContain('의사결정 기록');
      expect(execFileSync('git', ['-C', dir, 'log', '--format=%s']).toString().trim()).toBe(
        'chore: 프로젝트 초기 구조',
      );
      // 재호출은 중복 생성하지 않는다
      expect(
        (await e.c.post('/projects/shop-app/wizard/steps/folder/run', { input: {} })).statusCode,
      ).toBe(200);
      expect(
        execFileSync('git', ['-C', dir, 'rev-list', '--count', 'HEAD']).toString().trim(),
      ).toBe('1');

      const ci = await e.c.post('/projects/shop-app/wizard/steps/claude_init/run', { input: INIT });
      expect(ci.statusCode, ci.body).toBe(202);
      const st = await waitStep(e, 'shop-app', 'claude_init');
      expect(st.state, JSON.stringify(st)).toBe('done');
      expect(fs.readFileSync(path.join(dir, 'CLAUDE.md'), 'utf8')).toContain('쇼핑몰 서비스 지침');
      expect(execFileSync('git', ['-C', dir, 'log', '-1', '--format=%s']).toString().trim()).toBe(
        'docs: CLAUDE.md 초기화',
      );
      expect(e.callLog().filter((c) => c.jobKind === 'claude_init')).toHaveLength(1);

      const gh = await e.c.post('/projects/shop-app/wizard/steps/github/run', {
        input: { owner: 'me', name: 'shop-app', visibility: 'private' },
      });
      expect(gh.statusCode, gh.body).toBe(200);
      expect(e.gh.calls.some((c) => c.includes('--private'))).toBe(true);
      const proj = (await e.c.call('GET', '/projects/shop-app')).json<any>();
      expect(proj.remoteConnected).toBe(true);

      const se = await e.c.post('/projects/shop-app/wizard/steps/settings/run', {
        input: { set: { testCommand: 'npm test', maxRetries: 1 } },
      });
      expect(se.statusCode, se.body).toBe(200);
      const fin = await e.c.post('/projects/shop-app/wizard/finish');
      expect(fin.statusCode, fin.body).toBe(200);
      expect(fin.json<any>().status).toBe('active');
      const t = (await e.c.call('GET', '/tickets/SHOP-1')).json<any>();
      expect(t.status).toBe('done');
    }));

  it('중단·재개: claude 초기화 실패는 CLAUDE.md를 템플릿으로 복원하고 재시도할 수 있다. 건너뛰기도 가능', () =>
    withEnv(async (e) => {
      // maxRetries=0으로 한 번만 시도
      e.scenario([
        {
          match: { jobKind: 'claude_init' },
          writeFiles: { 'CLAUDE.md': '망가진 내용', 'src/extra.ts': 'x' },
          result: path.join(fixtures, 'stream.jsonl'), // json 블록 없음 → 형식 오류
        },
      ]);
      await e.c.post('/onboarding', BASIC);
      const dir = path.join(e.projectsRoot, 'shop-app');
      await e.c.post('/projects/shop-app/wizard/steps/folder/run', { input: {} });
      const t = (await e.c.call('GET', '/projects/shop-app/settings')).json<any>();
      expect(t.items.length).toBeGreaterThan(0);
      await e.c.patch('/projects/shop-app/settings', { set: { maxRetries: 0 } });
      await e.c.post('/projects/shop-app/wizard/steps/claude_init/run', { input: INIT });
      const st = await waitStep(e, 'shop-app', 'claude_init');
      expect(st.state).toBe('failed');
      expect(st.error).toContain('실패');
      expect(fs.readFileSync(path.join(dir, 'CLAUDE.md'), 'utf8')).toContain('# Shop App');
      expect(fs.existsSync(path.join(dir, 'src', 'extra.ts'))).toBe(false);
      // 재시도(재개)
      e.scenario(initOk);
      await e.c.post('/projects/shop-app/wizard/steps/claude_init/run', { input: INIT });
      expect((await waitStep(e, 'shop-app', 'claude_init')).state).toBe('done');
      // 건너뛰기(github)
      const sk = await e.c.post('/projects/shop-app/wizard/steps/github/skip');
      expect(sk.json<any>().state).toBe('skipped');
      expect(
        (await e.c.post('/projects/shop-app/wizard/steps/settings/skip')).json<any>().state,
      ).toBe('skipped');
      const fin = await e.c.post('/projects/shop-app/wizard/finish');
      expect(fin.statusCode, fin.body).toBe(200);
    }));

  it('GitHub: 이름 중복은 repo_exists, push 실패는 저장소를 유지하고 재시도에서 push만 한다', () =>
    withEnv(async (e) => {
      await e.c.post('/onboarding', BASIC);
      await e.c.post('/projects/shop-app/wizard/steps/folder/run', { input: {} });
      await e.c.post('/projects/shop-app/wizard/steps/claude_init/skip');
      e.gh.repos.add('me/shop-app');
      const dup = await e.c.post('/projects/shop-app/wizard/steps/github/run', {
        input: { owner: 'me', name: 'shop-app' },
      });
      expect(dup.json<any>().error.code).toBe('repo_exists');
      const g = { input: { owner: 'me', name: 'shop-two' } };
      // push 실패를 만들기 위해 create 직후 bare를 지운다
      const origRun = e.gh.run.bind(e.gh);
      e.gh.run = async (cwd, args) => {
        const r = await origRun(cwd, args);
        if (args[1] === 'create')
          fs.rmSync(path.join(e.root, 'bare', 'me__shop-two.git'), {
            recursive: true,
            force: true,
          });
        return r;
      };
      const bad = await e.c.post('/projects/shop-app/wizard/steps/github/run', g);
      expect(bad.statusCode).toBe(422);
      expect(bad.json<any>().error.code).toBe('step_failed');
      e.gh.run = origRun;
      execFileSync('git', [
        'init',
        '-q',
        '--bare',
        '-b',
        'main',
        path.join(e.root, 'bare', 'me__shop-two.git'),
      ]);
      const creates = () => e.gh.calls.filter((c) => c[1] === 'create').length;
      const before = creates();
      const ok = await e.c.post('/projects/shop-app/wizard/steps/github/run', g);
      expect(ok.statusCode, ok.body).toBe(200);
      expect(creates()).toBe(before);
    }));

  it('설정 단계: 잘못된 값은 400이고 단계는 pending으로 남으며 명령은 실행하지 않는다', () =>
    withEnv(async (e) => {
      await e.c.post('/onboarding', BASIC);
      await e.c.post('/projects/shop-app/wizard/steps/folder/run', { input: {} });
      await e.c.post('/projects/shop-app/wizard/steps/claude_init/skip');
      await e.c.post('/projects/shop-app/wizard/steps/github/skip');
      const bad = await e.c.post('/projects/shop-app/wizard/steps/settings/run', {
        input: { set: { maxRetries: 99 } },
      });
      expect(bad.statusCode).toBe(400);
      const w = (await e.c.call('GET', '/projects/shop-app/wizard')).json<any>();
      expect(w.steps.find((s: any) => s.stepKey === 'settings').state).toBe('pending');
    }));

  it('취소: 서버가 만든 폴더는 휴지통으로, 프로젝트는 deleted, slug는 재사용 가능, 저장소는 기본 유지', () =>
    withEnv(async (e) => {
      await e.c.post('/onboarding', BASIC);
      const dir = path.join(e.projectsRoot, 'shop-app');
      await e.c.post('/projects/shop-app/wizard/steps/folder/run', { input: {} });
      await e.c.post('/projects/shop-app/wizard/steps/claude_init/skip');
      await e.c.post('/projects/shop-app/wizard/steps/github/run', {
        input: { owner: 'me', name: 'shop-app' },
      });
      const pv = (await e.c.call('GET', '/projects/shop-app/wizard/cancel-preview')).json<any>();
      expect(pv.artifacts.find((a: any) => a.kind === 'github_repo').willRevert).toBe(false);
      const r = await e.c.post('/projects/shop-app/wizard/cancel', { deleteRepo: false });
      expect(r.statusCode, r.body).toBe(200);
      expect(r.json<any>().results.map((x: any) => x.target)).toEqual(['registration', 'folder']);
      expect(fs.existsSync(dir)).toBe(false);
      expect(fs.readdirSync(path.join(e.dataRoot, 'trash')).length).toBe(1);
      expect(e.gh.repos.has('me/shop-app')).toBe(true);
      expect(
        listProjects(e.repo, { includeDeleted: true }).find((p) => p.slug === 'shop-app')?.status,
      ).toBe('deleted');
      const again = await e.c.post('/onboarding', BASIC);
      expect(again.statusCode, again.body).toBe(201);
    }));

  it('취소: 원래 있던 빈 폴더는 서버가 만든 파일·.git만 지우고 폴더는 남긴다. deleteRepo는 재인증 필요', () =>
    withEnv(async (e) => {
      const dir = path.join(e.projectsRoot, 'shop-app');
      fs.mkdirSync(dir);
      await e.c.post('/onboarding', BASIC);
      await e.c.post('/projects/shop-app/wizard/steps/folder/run', { input: {} });
      await e.c.post('/projects/shop-app/wizard/steps/claude_init/skip');
      await e.c.post('/projects/shop-app/wizard/steps/github/run', {
        input: { owner: 'me', name: 'shop-app' },
      });
      const no = await e.c.post('/projects/shop-app/wizard/cancel', { deleteRepo: true });
      expect(no.json<any>().error.code).toBe('reauth_required');
      await e.reauth();
      const r = await e.c.post('/projects/shop-app/wizard/cancel', { deleteRepo: true });
      expect(r.statusCode, r.body).toBe(200);
      expect(fs.existsSync(dir)).toBe(true);
      expect(fs.readdirSync(dir)).toEqual([]);
      expect(e.gh.repos.has('me/shop-app')).toBe(false);
    }));
});
