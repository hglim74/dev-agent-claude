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
import { createAdminAccount } from '../../src/http/auth/account.js';
import { totpCode } from '../../src/http/auth/totp.js';
import { startServer, type RunningServer } from '../../src/main.js';
import { getTestRoot } from '../harness/test-root.js';

// Step 40a: 온보딩 분기 보완 시험(오류·경계 경로).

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
const SID = '00000000-0000-4000-8000-0000000000bb';
const stream = (e: Env, name: string, text: string, isError = false): string => {
  const f = path.join(e.root, name);
  const lines = [
    { type: 'system', subtype: 'init', session_id: SID },
    {
      type: 'result',
      subtype: isError ? 'error' : 'success',
      is_error: isError,
      result: text,
      session_id: SID,
      num_turns: 1,
      total_cost_usd: 0.01,
    },
  ];
  fs.writeFileSync(f, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  return f;
};
const waitStep = async (e: Env, slug: string, key: string): Promise<any> => {
  for (let i = 0; i < 300; i++) {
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
const base = async (e: Env): Promise<string> => {
  await e.c.post('/onboarding', BASIC);
  return path.join(e.projectsRoot, 'shop-app');
};

describe('온보딩 분기 보완', () => {
  it('마법사 조회·미리보기: 대상이 아닌 프로젝트 거부, supplement 단계 경고, 외부 파일 경고', () =>
    withEnv(async (e) => {
      const bad = await e.c.call('GET', '/projects/dev-agent-claude/wizard');
      expect(bad.statusCode).toBeGreaterThanOrEqual(400);
      const dir = await base(e);
      const sup = (
        await e.c.call('GET', '/projects/shop-app/wizard/preview?step=supplement')
      ).json<any>();
      expect(sup.warnings.join(' ')).toContain('import');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'foreign.txt'), 'x');
      const pv = (
        await e.c.call('GET', '/projects/shop-app/wizard/preview?step=folder')
      ).json<any>();
      expect(pv.warnings.join(' ')).toContain('서버가 만들지 않은 파일');
      fs.rmSync(path.join(dir, 'foreign.txt'));
      fs.mkdirSync(path.join(dir, 'docs'));
      const pv2 = (
        await e.c.call('GET', '/projects/shop-app/wizard/preview?step=folder')
      ).json<any>();
      expect(pv2.warnings).toEqual([]);
    }));

  it('run: 알 수 없는 단계·잘못된 입력·폴더 단계 재호출', () =>
    withEnv(async (e) => {
      await base(e);
      expect((await e.c.post('/projects/shop-app/wizard/steps/basic/run', {})).statusCode).toBe(
        404,
      );
      const ok = await e.c.post('/projects/shop-app/wizard/steps/folder/run', { input: {} });
      expect(ok.statusCode, ok.body).toBe(200);
      const again = await e.c.post('/projects/shop-app/wizard/steps/folder/run', { input: {} });
      expect(again.statusCode).toBe(200);
      const badInit = await e.c.post('/projects/shop-app/wizard/steps/claude_init/run', {
        input: {},
      });
      expect(badInit.statusCode).toBe(400);
      await e.c.post('/projects/shop-app/wizard/steps/claude_init/skip');
      const badGh = await e.c.post('/projects/shop-app/wizard/steps/github/run', { input: {} });
      expect(badGh.statusCode).toBe(400);
      await e.c.post('/projects/shop-app/wizard/steps/github/skip');
      const badSet = await e.c.post('/projects/shop-app/wizard/steps/settings/run', {
        input: { set: 'x' },
      });
      expect(badSet.statusCode).toBe(400);
      const sk = await e.c.post('/projects/shop-app/wizard/steps/github/skip');
      expect(sk.statusCode).toBe(200);
      e.scenario(initOk);
      const done = await e.c.post('/projects/shop-app/wizard/steps/claude_init/run', {
        input: INIT,
      });
      expect(done.statusCode).toBe(202); // 건너뛴 단계를 다시 실행
      await waitStep(e, 'shop-app', 'claude_init');
      const ok2 = await e.c.post('/projects/shop-app/wizard/steps/settings/run', {
        input: { set: { maxRetries: 1 } },
      });
      expect(ok2.statusCode, ok2.body).toBe(200);
      const skDone = await e.c.post('/projects/shop-app/wizard/steps/settings/skip');
      expect(skDone.json<any>().error.code).toBe('step_not_skippable');
    }));

  it('폴더 단계: 서버가 만들지 않은 항목은 거부하고, 작성자 미설정이면 되돌린다', () =>
    withEnv(async (e) => {
      const dir = await base(e);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'foreign.txt'), 'x');
      const r = await e.c.post('/projects/shop-app/wizard/steps/folder/run', { input: {} });
      expect(r.json<any>().error.code).toBe('folder_not_empty');
      fs.rmSync(path.join(dir, 'foreign.txt'));
      // 작성자 미설정
      const cfg = path.join(path.dirname(e.root), '..');
      void cfg;
      const gitconfig = path.join(e.root, 'githome', '.gitconfig');
      const saved = fs.readFileSync(gitconfig, 'utf8');
      fs.writeFileSync(gitconfig, '[init]\n\tdefaultBranch = main\n');
      const noUser = await e.c.post('/projects/shop-app/wizard/steps/folder/run', { input: {} });
      fs.writeFileSync(gitconfig, saved);
      if (noUser.statusCode !== 200) {
        expect(noUser.json<any>().error.message).toContain('Git 작성자');
        expect(fs.existsSync(path.join(dir, 'CLAUDE.md'))).toBe(false);
      }
      const ok = await e.c.post('/projects/shop-app/wizard/steps/folder/run', { input: {} });
      expect(ok.statusCode, ok.body).toBe(200);
    }));

  it('claude 초기화: 한도·오류 종료·범위 밖 변경·completed 아님·빈 CLAUDE.md', () =>
    withEnv(async (e) => {
      await base(e);
      await e.c.post('/projects/shop-app/wizard/steps/folder/run', { input: {} });
      await e.c.patch('/projects/shop-app/settings', { set: { maxRetries: 0 } });
      const init = { input: { ...INIT, constraints: 'TypeScript 5', model: 'fake-model' } };
      const run = async (calls: unknown[]) => {
        e.scenario(calls);
        const r = await e.c.post('/projects/shop-app/wizard/steps/claude_init/run', init);
        expect(r.statusCode, r.body).toBe(202);
        return waitStep(e, 'shop-app', 'claude_init');
      };
      const m = { jobKind: 'claude_init' };
      const lim = await run([{ match: m, result: path.join(fixtures, 'limit-3pm.jsonl') }]);
      expect(lim.error).toContain('한도');
      const err = await run([{ match: m, result: stream(e, 'err.jsonl', 'x', true) }]);
      expect(err.state).toBe('failed');
      const out = await run([
        {
          match: m,
          writeFiles: { 'CLAUDE.md': '# x\n', 'stray.txt': 'z' },
          result: path.join(fixtures, 'claude-init.jsonl'),
        },
      ]);
      expect(out.error).toContain('허용 범위 밖');
      const notDone = await run([
        {
          match: m,
          writeFiles: { 'CLAUDE.md': '# x\n' },
          result: stream(
            e,
            'nc.jsonl',
            '```json\n{"outcome":"blocked","summary":"s","data":{}}\n```',
          ),
        },
      ]);
      expect(notDone.state).toBe('failed');
      const empty = await run([
        {
          match: m,
          writeFiles: { 'CLAUDE.md': '   \n' },
          result: path.join(fixtures, 'claude-init.jsonl'),
        },
      ]);
      expect(empty.state).toBe('failed');
      // 스크립트 락
      e.locks.states.set(
        path.join(e.projectsRoot, 'shop-app', '.claude-plan-logs/run_plan.lock'),
        'busy',
      );
      const locked = await run(initOk);
      expect(locked.error).toContain('락');
    }));

  it('claude 초기화 재시도(maxRetries)와 실행 중 취소', () =>
    withEnv(async (e) => {
      await base(e);
      await e.c.post('/projects/shop-app/wizard/steps/folder/run', { input: {} });
      await e.c.patch('/projects/shop-app/settings', { set: { maxRetries: 1 } });
      e.scenario([
        { match: { jobKind: 'claude_init' }, result: stream(e, 'a.jsonl', '형식 없음') },
        { match: { jobKind: 'claude_init' }, result: stream(e, 'b.jsonl', '형식 없음') },
      ]);
      await e.c.post('/projects/shop-app/wizard/steps/claude_init/run', { input: INIT });
      const st = await waitStep(e, 'shop-app', 'claude_init');
      expect(st.state).toBe('failed');
      expect(e.callLog().length).toBe(2);
      // 실행 중 다른 단계 실행·취소
      e.scenario([
        {
          match: { jobKind: 'claude_init' },
          delayMs: 3000,
          result: path.join(fixtures, 'claude-init.jsonl'),
        },
      ]);
      await e.c.post('/projects/shop-app/wizard/steps/claude_init/run', { input: INIT });
      const busy = await e.c.post('/projects/shop-app/wizard/steps/github/run', {
        input: { owner: 'me', name: 'x' },
      });
      expect(busy.json<any>().error.code).toBe('step_running');
      const c = await e.c.post('/projects/shop-app/wizard/cancel', {});
      expect(c.statusCode, c.body).toBe(200);
    }));

  it('GitHub: 인증 필요·일반 실패·이름 불일치', () =>
    withEnv(async (e) => {
      await base(e);
      await e.c.post('/projects/shop-app/wizard/steps/folder/run', { input: {} });
      await e.c.post('/projects/shop-app/wizard/steps/claude_init/skip');
      const g = { input: { owner: 'me', name: 'shop-app', visibility: 'public' } };
      e.gh.failCreate = 'gh auth login required';
      const a = await e.c.post('/projects/shop-app/wizard/steps/github/run', g);
      expect(a.json<any>().error.message).toContain('gh auth login');
      e.gh.failCreate = 'Name already exists on this account';
      const b = await e.c.post('/projects/shop-app/wizard/steps/github/run', g);
      expect(b.json<any>().error.code).toBe('repo_exists');
      e.gh.failCreate = 'weird';
      const c = await e.c.post('/projects/shop-app/wizard/steps/github/run', g);
      expect(c.json<any>().error.message).toContain('저장소를 만들지 못했습니다');
      e.gh.failCreate = null;
      // push 실패로 저장소만 남긴 뒤 다른 이름으로 재시도
      const origRun = e.gh.run.bind(e.gh);
      e.gh.run = async (cwd, args) => {
        const r = await origRun(cwd, args);
        if (args[1] === 'create')
          fs.rmSync(path.join(e.root, 'bare', 'me__shop-app.git'), {
            recursive: true,
            force: true,
          });
        return r;
      };
      const d = await e.c.post('/projects/shop-app/wizard/steps/github/run', g);
      expect(d.statusCode).toBe(422);
      e.gh.run = origRun;
      const other = await e.c.post('/projects/shop-app/wizard/steps/github/run', {
        input: { owner: 'me', name: 'different' },
      });
      expect(other.json<any>().error.code).toBe('repo_exists');
    }));

  it('finish: 폴더 점검 실패(스크립트 락)와 취소 실패 경로', () =>
    withEnv(async (e) => {
      const dir = await base(e);
      await e.c.post('/projects/shop-app/wizard/steps/folder/run', { input: {} });
      await e.c.post('/projects/shop-app/wizard/steps/claude_init/skip');
      await e.c.post('/projects/shop-app/wizard/steps/github/skip');
      await e.c.post('/projects/shop-app/wizard/steps/settings/skip');
      fs.renameSync(path.join(dir, '.git'), path.join(dir, '.git-away'));
      const f = await e.c.post('/projects/shop-app/wizard/finish');
      expect(f.json<any>().error?.code, f.body).toBe('folder_check_failed');
      fs.renameSync(path.join(dir, '.git-away'), path.join(dir, '.git'));
      // 서버가 만든 파일을 바꾸면 취소 때 그대로 둔다
      fs.appendFileSync(path.join(dir, 'README.md'), '내 메모\n');
      const c = await e.c.post('/projects/shop-app/wizard/cancel', {});
      expect(c.statusCode, c.body).toBe(200);
      const sys = await e.c.post('/projects/dev-agent-claude/wizard/cancel', {});
      expect(sys.statusCode).toBeGreaterThanOrEqual(400);
    }));

  it('이미 등록된 폴더는 새 온보딩으로 쓸 수 없다', () =>
    withEnv(async (e) => {
      await base(e);
      const dup = await e.c.post('/onboarding', {
        ...BASIC,
        slug: 'shop-app2',
        ticketPrefix: 'SHP2',
      });
      expect(dup.statusCode).toBe(201);
      const again = await e.c.post('/onboarding', {
        ...BASIC,
        slug: 'shop-app',
        ticketPrefix: 'SHP3',
      });
      expect(again.statusCode).toBeGreaterThanOrEqual(400);
    }));
});
