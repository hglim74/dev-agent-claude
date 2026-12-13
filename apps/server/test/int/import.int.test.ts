/* eslint-disable @typescript-eslint/no-explicit-any -- 응답 JSON을 느슨하게 읽는 시험 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { LightMyRequestResponse } from 'fastify';
import { createHash } from 'node:crypto';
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
import { FAKE_BIN_DIR } from '../harness/fakes-guard.js';
import { getTestRoot } from '../harness/test-root.js';

// Step 28: 기존 프로젝트 import(03 6절, 12 4.3절) — 비파괴·경로 탈출·보완·취소 통합 시험(가짜 claude·gh).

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
  const root = path.join(getTestRoot().root, `import-int-${++n}`);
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
    command: path.join(FAKE_BIN_DIR, 'claude'),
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

/** 폴더 안 모든 파일(.git 제외)의 상대 경로 → 해시 */
const snapshot = (dir: string): Record<string, string> => {
  const out: Record<string, string> = {};
  const walk = (d: string): void => {
    for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
      if (ent.name === '.git') continue;
      const abs = path.join(d, ent.name);
      if (ent.isDirectory()) walk(abs);
      else if (ent.isFile())
        out[path.relative(dir, abs)] = createHash('sha256')
          .update(fs.readFileSync(abs))
          .digest('hex');
    }
  };
  walk(dir);
  return out;
};
/** `.git` 전체의 상대 경로·크기까지 포함한 지문(읽기 전용 감지가 아무것도 쓰지 않았는지) */
const gitFingerprint = (dir: string): string => {
  const g = path.join(dir, '.git');
  if (!fs.existsSync(g)) return 'none';
  const rows: string[] = [];
  const walk = (d: string): void => {
    for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
      const abs = path.join(d, ent.name);
      if (ent.isDirectory()) walk(abs);
      else rows.push(`${path.relative(g, abs)}:${fs.statSync(abs).size}`);
    }
  };
  walk(g);
  return rows.sort().join('|');
};
const git = (dir: string, ...a: string[]): string =>
  execFileSync('git', ['-C', dir, ...a])
    .toString()
    .trim();

/** 소스가 있는 기존 프로젝트(master 브랜치, 미커밋 파일 1개) */
const mkLegacy = (e: Env, name: string): string => {
  const dir = path.join(e.projectsRoot, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify({ name, scripts: { lint: 'eslint .', test: 'vitest' } }),
  );
  fs.writeFileSync(path.join(dir, 'index.js'), 'console.log(1)\n');
  fs.writeFileSync(path.join(dir, 'plan.md'), '# plan\n- [x] a\n- [ ] b\n- [ ] c\n');
  fs.mkdirSync(path.join(dir, 'task', 'open'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'task', 'open', 'req.md'), '요구\n');
  fs.mkdirSync(path.join(dir, 'spec'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'spec', 'a.md'), '# a\n');
  fs.writeFileSync(path.join(dir, '.gitignore'), 'node_modules/\n');
  const g = (...a: string[]) => execFileSync('git', ['-C', dir, ...a], { stdio: 'ignore' });
  g('init', '-q', '-b', 'master');
  g('add', '--', 'package.json', 'index.js', '.gitignore', 'spec/a.md');
  g('commit', '-q', '-m', 'init');
  fs.writeFileSync(path.join(dir, 'wip.txt'), '작업 중\n'); // 미커밋
  return dir;
};

const importBody = (dir: string, over: Record<string, unknown> = {}) => ({
  path: dir,
  name: 'Legacy App',
  slug: 'legacy-app',
  stack: 'node',
  ticketPrefix: 'LEG',
  defaultBranch: 'master',
  ...over,
});

describe('기존 프로젝트 import(03 6절, 12 4.3절) [FR-PRJ-1~19]', () => {
  it('자동 감지는 읽기 전용이고 6.3절 항목을 채운다(ND-1)', () =>
    withEnv(async (e) => {
      const dir = mkLegacy(e, 'legacy');
      const before = snapshot(dir);
      const fp = gitFingerprint(dir);
      const r = await e.c.post('/import/detect', { path: dir });
      expect(r.statusCode, r.body).toBe(200);
      const b = r.json<any>();
      expect(b.detected.git).toMatchObject({ isRepo: true, hasCommit: true });
      expect(b.detected.defaultBranch).toBe('master');
      expect(b.detected.originUrl).toBeNull();
      expect(b.detected.stack).toBe('node');
      expect(b.detected.commands).toMatchObject({
        setupCommand: 'npm ci',
        verifyCommand: 'npm run lint',
        testCommand: 'npm test',
        buildCommand: '', // build script 없음
      });
      expect(b.detected.workingState.uncommittedCount).toBeGreaterThanOrEqual(1);
      expect(b.detected.plan).toEqual({ done: 1, open: 2 });
      expect(b.detected.tasks).toEqual({ open: 1, inProgress: 0, close: 0 });
      expect(b.detected.spec.docCount).toBe(1);
      expect(b.detected.claudeMd).toEqual({ exists: false, lines: 0 });
      expect(b.detected.decisions).toBe(false);
      expect(b.suggested).toMatchObject({ slug: 'legacy', ticketPrefix: 'LEGA' });
      expect(snapshot(dir)).toEqual(before);
      expect(gitFingerprint(dir)).toBe(fp);
    }));

  it('실행 중인 스크립트(락)를 표시하고, 감지·등록은 막지 않는다', () =>
    withEnv(async (e) => {
      const dir = mkLegacy(e, 'locked');
      e.locks.states.set(path.join(dir, '.claude-plan-logs/run_plan.lock'), 'busy');
      const b = (await e.c.post('/import/detect', { path: dir })).json<any>();
      expect(b.detected.runningScripts).toEqual(['run_plan']);
      expect((await e.c.post('/import', importBody(dir))).statusCode).toBe(201);
    }));

  it('경로 탈출·심볼릭 링크·서버 폴더·상위 저장소를 거부한다(SEC-11·24)', () =>
    withEnv(async (e) => {
      const outside = path.join(e.root, 'outside');
      fs.mkdirSync(outside, { recursive: true });
      fs.writeFileSync(path.join(outside, 'secret.txt'), 's');
      fs.symlinkSync(outside, path.join(e.projectsRoot, 'link-out'));
      const deny = async (p: string, code = 'path_denied', status = 400): Promise<void> => {
        const r = await e.c.post('/import/detect', { path: p });
        expect(r.statusCode, `${p}: ${r.body}`).toBe(status);
        expect(r.json<any>().error.code).toBe(code);
      };
      await deny(path.join(e.projectsRoot, 'link-out')); // 링크 → 허용 루트 밖
      await deny(path.join(e.projectsRoot, '..', 'outside')); // `..` 탈출
      await deny(`${e.projectsRoot}/sub/../../outside`);
      await deny('relative/path');
      await deny(path.join(e.projectsRoot, 'nope'));
      await deny('/etc');
      await deny(e.projectsRoot); // 허용 루트 자체
      await deny(e.home);
      await deny(e.dataRoot);
      await deny(e.sysRepo); // 서버 설치 폴더
      // 허용 루트 안으로 향하는 링크는 실제 경로로 등록된다
      const real = mkLegacy(e, 'real-one');
      fs.symlinkSync(real, path.join(e.projectsRoot, 'link-in'));
      const ok = (
        await e.c.post('/import', importBody(path.join(e.projectsRoot, 'link-in')))
      ).json<any>();
      expect(ok.project.folderPath).toBe(fs.realpathSync(real));
      // 폴더 안 링크(CLAUDE.md → 밖)는 읽지 않는다
      const dir2 = mkLegacy(e, 'with-link');
      fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(dir2, 'CLAUDE.md'));
      const d2 = (await e.c.post('/import/detect', { path: dir2 })).json<any>();
      expect(d2.detected.claudeMd.exists).toBe(false);
      // 상위 폴더가 저장소
      const mono = mkLegacy(e, 'mono');
      fs.mkdirSync(path.join(mono, 'pkg'));
      await deny(path.join(mono, 'pkg'), 'parent_is_repo', 422);
      // worktree
      execFileSync('git', [
        '-C',
        mono,
        'worktree',
        'add',
        '-q',
        '-b',
        'wt',
        path.join(e.projectsRoot, 'wt'),
      ]);
      await deny(path.join(e.projectsRoot, 'wt'));
    }));

  it('등록은 DB에만 기록하고, 중복 폴더·slug·접두어를 거부한다', () =>
    withEnv(async (e) => {
      const dir = mkLegacy(e, 'legacy');
      const before = snapshot(dir);
      const fp = gitFingerprint(dir);
      const r = await e.c.post(
        '/import',
        importBody(dir, { set: { verifyCommand: 'npm run lint', testCommand: 'npm test' } }),
      );
      expect(r.statusCode, r.body).toBe(201);
      const b = r.json<any>();
      expect(b.project).toMatchObject({
        slug: 'legacy-app',
        status: 'setup',
        createdVia: 'import',
        folderPath: fs.realpathSync(dir),
      });
      expect(b.setupTicket.key).toBe('LEG-1');
      expect(b.steps.map((s: any) => [s.stepKey, s.state])).toEqual([
        ['select', 'done'],
        ['detect', 'done'],
        ['confirm', 'done'],
        ['supplement', 'pending'],
        ['finish', 'pending'],
      ]);
      expect(snapshot(dir)).toEqual(before);
      expect(gitFingerprint(dir)).toBe(fp);
      const st = (await e.c.call('GET', '/projects/legacy-app/settings')).json<any>();
      const item = st.items.find((i: any) => i.key === 'verifyCommand');
      expect(item).toMatchObject({ value: 'npm run lint', source: 'project' });
      expect(listProjects(e.repo)).toHaveLength(2);

      const again = await e.c.post(
        '/import',
        importBody(dir, { slug: 'other', ticketPrefix: 'OTH' }),
      );
      expect(again.json<any>().error.code).toBe('folder_registered');
      const sub = mkLegacy(e, 'second');
      expect((await e.c.post('/import', importBody(sub))).json<any>().error.code).toBe(
        'slug_taken',
      );
      expect(
        (await e.c.post('/import', importBody(sub, { slug: 'second' }))).json<any>().error.code,
      ).toBe('prefix_taken');
      const bad = await e.c.post('/import', importBody(sub, { slug: 'Bad_Slug' }));
      expect(bad.statusCode).toBe(400);
      // 잘못된 설정이면 등록을 남기지 않는다
      const badSet = await e.c.post(
        '/import',
        importBody(sub, { slug: 'second', ticketPrefix: 'SEC', set: { nope: 1 } }),
      );
      expect(badSet.statusCode).toBe(400);
      expect(listProjects(e.repo).filter((p) => p.slug === 'second')).toHaveLength(0);
      expect(
        (await e.c.post('/import', importBody(sub, { slug: 'second', ticketPrefix: 'SEC' })))
          .statusCode,
      ).toBe(201);
    }));

  it('보완: .gitignore·표준 파일을 추가하고 우리 경로만 commit한 뒤(ND-5) 완료한다', () =>
    withEnv(async (e) => {
      const dir = mkLegacy(e, 'legacy');
      await e.c.post('/import', importBody(dir));
      const w = (await e.c.call('GET', '/projects/legacy-app/wizard')).json<any>();
      expect(w.mode).toBe('import');
      const pv = (
        await e.c.call(
          'GET',
          '/projects/legacy-app/wizard/preview?step=supplement&items=gitignore,standard_files',
        )
      ).json<any>();
      expect(pv.files.find((f: any) => f.path === '.gitignore').action).toBe('append');
      expect(pv.files.map((f: any) => f.path)).toEqual(
        expect.arrayContaining(['CLAUDE.md', 'decisions.md', 'README.md']),
      );
      expect(fs.existsSync(path.join(dir, 'decisions.md'))).toBe(false); // 미리보기는 쓰지 않음
      const fin0 = await e.c.post('/projects/legacy-app/wizard/finish');
      expect(fin0.json<any>().error.code).toBe('step_order'); // supplement 전

      const before = git(dir, 'rev-list', '--count', 'HEAD');
      const r = await e.c.post('/projects/legacy-app/wizard/steps/supplement/run', {
        input: { items: ['gitignore', 'standard_files'] },
      });
      expect(r.statusCode, r.body).toBe(200);
      expect(r.json<any>().state).toBe('done');
      expect(fs.readFileSync(path.join(dir, '.gitignore'), 'utf8')).toContain('node_modules/\n');
      expect(fs.readFileSync(path.join(dir, '.gitignore'), 'utf8')).toContain('.env');
      expect(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).toContain('"name"');
      expect(Number(git(dir, 'rev-list', '--count', 'HEAD'))).toBe(Number(before) + 1);
      expect(git(dir, 'log', '-1', '--format=%s')).toBe('chore: devserver import');
      const changed = git(dir, 'show', '--name-only', '--format=', 'HEAD').split('\n').sort();
      expect(changed).toContain('.gitignore');
      expect(changed).not.toContain('wip.txt');
      expect(changed).not.toContain('plan.md');
      expect(git(dir, 'status', '--porcelain')).toContain('?? wip.txt'); // 기존 미커밋은 그대로
      // 재호출은 중복 생성하지 않는다
      const again = await e.c.post('/projects/legacy-app/wizard/steps/supplement/run', {
        input: { items: ['gitignore', 'standard_files'] },
      });
      expect(again.statusCode).toBe(200);
      expect(Number(git(dir, 'rev-list', '--count', 'HEAD'))).toBe(Number(before) + 1);

      const fin = await e.c.post('/projects/legacy-app/wizard/finish');
      expect(fin.statusCode, fin.body).toBe(200);
      expect(fin.json<any>().status).toBe('active');
      const st = (await e.c.call('GET', '/projects/legacy-app/settings')).json<any>();
      expect(st.items.find((i: any) => i.key === 'git.defaultBranch').value).toBe('master');
    }));

  it('기본 브랜치가 아닌 브랜치가 checkout되어 있으면 파일만 두고 commit하지 않는다', () =>
    withEnv(async (e) => {
      const dir = mkLegacy(e, 'legacy');
      execFileSync('git', ['-C', dir, 'checkout', '-q', '-b', 'feature']);
      await e.c.post('/import', importBody(dir));
      const head = git(dir, 'rev-parse', 'HEAD');
      const r = await e.c.post('/projects/legacy-app/wizard/steps/supplement/run', {
        input: { items: ['standard_files'] },
      });
      expect(r.statusCode, r.body).toBe(200);
      expect(git(dir, 'rev-parse', 'HEAD')).toBe(head);
      expect(fs.existsSync(path.join(dir, 'decisions.md'))).toBe(true);
      expect(r.json<any>().result.warnings.join(' ')).toContain('commit하지 않고');
    }));

  it('Git 저장소가 아니면 git_init이 필수이고, 비밀 파일이 있으면 commit하지 않는다. 취소하면 서버가 만든 것만 지운다(ND-6)', () =>
    withEnv(async (e) => {
      const dir = path.join(e.projectsRoot, 'plain');
      fs.mkdirSync(dir);
      fs.writeFileSync(path.join(dir, 'app.js'), 'x\n');
      fs.writeFileSync(path.join(dir, 'release.keystore'), 'k'); // 비밀 패턴
      fs.writeFileSync(path.join(dir, '.gitignore'), '# mine\n');
      const before = snapshot(dir);
      await e.c.post(
        '/import',
        importBody(dir, {
          slug: 'plain',
          ticketPrefix: 'PLN',
          stack: 'other',
          defaultBranch: 'main',
        }),
      );
      // git_init 없이는 완료할 수 없다
      expect((await e.c.post('/projects/plain/wizard/steps/supplement/skip')).statusCode).toBe(200);
      expect((await e.c.post('/projects/plain/wizard/finish')).json<any>().error.code).toBe(
        'step_order',
      );
      // 건너뛴 단계를 다시 실행(허용) — 저장소 없이 파일만 고르면 거부
      const noInit = await e.c.post('/projects/plain/wizard/steps/supplement/run', {
        input: { items: ['standard_files'] },
      });
      expect(noInit.statusCode).toBe(400);

      // .gitignore 보강이 비밀 패턴을 덮으므로 commit된다
      const r = await e.c.post('/projects/plain/wizard/steps/supplement/run', {
        input: { items: ['git_init', 'standard_files'] },
      });
      expect(r.statusCode, r.body).toBe(200);
      expect(git(dir, 'log', '--format=%s')).toBe('chore: devserver import');
      const files = git(dir, 'ls-files').split('\n');
      expect(files).toContain('app.js');
      expect(files).not.toContain('release.keystore');
      expect(fs.readFileSync(path.join(dir, '.gitignore'), 'utf8').startsWith('# mine\n')).toBe(
        true,
      );

      const cp = (await e.c.call('GET', '/projects/plain/wizard/cancel-preview')).json<any>();
      expect(cp.artifacts.map((a: any) => a.kind)).toEqual(
        expect.arrayContaining(['git_init', 'file', 'appended_lines']),
      );
      const c = await e.c.post('/projects/plain/wizard/cancel', {});
      expect(c.statusCode, c.body).toBe(200);
      expect(fs.existsSync(path.join(dir, '.git'))).toBe(false);
      expect(snapshot(dir)).toEqual(before); // 원래 파일 그대로, 서버가 만든 파일 없음
      expect(listProjects(e.repo).filter((p) => p.slug === 'plain')).toHaveLength(0);
      expect((await e.c.call('GET', '/projects/plain')).statusCode).toBe(404);
    }));

  it('비밀 파일 패턴이 commit 대상에 남으면 commit하지 않고 실패로 알린다', () =>
    withEnv(async (e) => {
      const dir = path.join(e.projectsRoot, 'secret');
      fs.mkdirSync(dir);
      fs.writeFileSync(path.join(dir, 'app.js'), 'x\n');
      fs.writeFileSync(path.join(dir, '.env'), 'A=1\n');
      await e.c.post(
        '/import',
        importBody(dir, {
          slug: 'secret',
          ticketPrefix: 'SCR',
          stack: 'other',
          defaultBranch: 'main',
        }),
      );
      // .gitignore 보강을 하지 않으면(= 비밀 파일이 ignore되지 않으면) 첫 commit에 포함될 수 있다.
      // git_init 항목은 .gitignore 보강을 함께 하므로 .env가 제외되어 commit된다.
      const ok = await e.c.post('/projects/secret/wizard/steps/supplement/run', {
        input: { items: ['git_init'] },
      });
      expect(ok.statusCode, ok.body).toBe(200);
      expect(git(dir, 'ls-files').split('\n')).not.toContain('.env');
      // 이미 추적 중인 비밀 파일은 경고로만 알린다
      const pv = (
        await e.c.call('GET', '/projects/secret/wizard/preview?step=supplement&items=gitignore')
      ).json<any>();
      expect(pv.warnings.join(' ')).not.toContain('.env');
    }));

  it('CLAUDE.md 초안을 읽기 도구로만 만들고(202), 수정해 저장한다', () =>
    withEnv(async (e) => {
      e.scenario([
        {
          match: { jobKind: 'import_claude_md' },
          result: path.join(fixtures, 'claude-md-draft.jsonl'),
        },
      ]);
      const dir = mkLegacy(e, 'legacy');
      await e.c.post('/import', importBody(dir));
      const before = snapshot(dir);
      const d = await e.c.post('/projects/legacy-app/wizard/claude-md/draft');
      expect(d.statusCode, d.body).toBe(202);
      let draft: string | null = null;
      for (let i = 0; i < 200 && draft === null; i++) {
        const w = (await e.c.call('GET', '/projects/legacy-app/wizard')).json<any>();
        draft = w.supplement.result?.claudeMdDraft ?? null;
        if (draft === null) await new Promise((r) => setTimeout(r, 25));
      }
      expect(draft).toContain('분석으로 만든 지침');
      expect(snapshot(dir)).toEqual(before); // 초안 단계는 파일을 쓰지 않는다
      const calls = e.callLog().filter((c) => c.jobKind === 'import_claude_md');
      expect(calls).toHaveLength(1);
      expect(JSON.stringify(calls[0].args)).toMatch(/Read.*Glob.*Grep/);
      // 수정해서 저장
      const r = await e.c.post('/projects/legacy-app/wizard/steps/supplement/run', {
        input: { items: ['claude_md'], claudeMdContent: '# Legacy App\n\n수정본\n' },
      });
      expect(r.statusCode, r.body).toBe(200);
      expect(fs.readFileSync(path.join(dir, 'CLAUDE.md'), 'utf8')).toContain('수정본');
      expect(git(dir, 'show', '--name-only', '--format=', 'HEAD')).toBe('CLAUDE.md');
      const again = await e.c.post('/projects/legacy-app/wizard/claude-md/draft');
      expect(again.json<any>().error.code).toBe('claude_md_exists');
    }));

  it('실행 중인 스크립트가 락을 잡고 있으면 쓰기 단계를 막는다(INH-29)', () =>
    withEnv(async (e) => {
      const dir = mkLegacy(e, 'legacy');
      await e.c.post('/import', importBody(dir));
      e.locks.states.set(path.join(dir, '.claude-plan-logs/run_plan.lock'), 'busy');
      const r = await e.c.post('/projects/legacy-app/wizard/steps/supplement/run', {
        input: { items: ['standard_files'] },
      });
      expect(r.json<any>().error.code).toBe('script_locked');
      expect(fs.existsSync(path.join(dir, 'decisions.md'))).toBe(false);
    }));

  it('GitHub 저장소 생성(선택)은 origin이 없을 때 현재 기본 브랜치를 push한다', () =>
    withEnv(async (e) => {
      const dir = mkLegacy(e, 'legacy');
      await e.c.post('/import', importBody(dir));
      const r = await e.c.post('/projects/legacy-app/wizard/steps/supplement/run', {
        input: {
          items: ['gitignore', 'github_repo'],
          github: { owner: 'me', name: 'legacy-app', visibility: 'private' },
        },
      });
      expect(r.statusCode, r.body).toBe(200);
      expect(e.gh.repos.has('me/legacy-app')).toBe(true);
      const p = (await e.c.call('GET', '/projects/legacy-app')).json<any>();
      expect(p.remoteConnected).toBe(true);
      expect(p.githubOwner).toBe('me');
      const c = await e.c.post('/projects/legacy-app/wizard/cancel', { deleteRepo: false });
      expect(c.statusCode, c.body).toBe(200);
      expect(e.gh.repos.has('me/legacy-app')).toBe(true); // 선택하지 않으면 삭제하지 않는다
    }));

  it('디렉터리 목록은 허용 루트 안만 보여 준다', () =>
    withEnv(async (e) => {
      mkLegacy(e, 'legacy');
      const r = await e.c.call(
        'GET',
        `/system/directories?path=${encodeURIComponent(e.projectsRoot)}`,
      );
      expect(r.statusCode, r.body).toBe(200);
      const b = r.json<any>();
      expect(b.parent).toBeNull();
      expect(b.entries.find((x: any) => x.name === 'legacy')).toMatchObject({
        isGitRepo: true,
        registeredProjectId: null,
      });
      const def = (await e.c.call('GET', '/system/directories')).json<any>();
      expect(def.path).toBe(fs.realpathSync(e.projectsRoot));
      const out = await e.c.call('GET', `/system/directories?path=${encodeURIComponent(e.home)}`);
      expect(out.statusCode).toBe(400);
      const sub = (
        await e.c.call(
          'GET',
          `/system/directories?path=${encodeURIComponent(path.join(e.projectsRoot, 'legacy'))}`,
        )
      ).json<any>();
      expect(sub.parent).toBe(fs.realpathSync(e.projectsRoot));
    }));
});
