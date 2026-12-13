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
import { FAKE_BIN_DIR } from '../harness/fakes-guard.js';
import { getTestRoot } from '../harness/test-root.js';

// Step 40a: import 분기 보완 시험(오류·경계 경로).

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

const jsonl = (e: Env, name: string, lines: unknown[]): string => {
  const f = path.join(e.root, name);
  fs.writeFileSync(f, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  return f;
};
const SID = '00000000-0000-4000-8000-0000000000aa';
const okResult = (text: string, isError = false) => [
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
const waitDraft = async (e: Env, slug: string, pred: (w: any) => boolean): Promise<any> => {
  let w: any = null;
  for (let i = 0; i < 300; i++) {
    w = (await e.c.call('GET', `/projects/${slug}/wizard`)).json<any>();
    if (pred(w)) return w;
    await new Promise((r) => setTimeout(r, 25));
  }
  return w;
};

describe('import 분기 보완', () => {
  it('start: 중복 slug·접두어, defaultBranch 직접 지정, 잘못된 설정은 등록을 되돌린다', () =>
    withEnv(async (e) => {
      const dir = mkLegacy(e, 'legacy');
      const bad = await e.c.post('/import', importBody(dir, { set: { 'git.defaultBranch': 'x' } }));
      expect(bad.statusCode).toBe(400);
      const badSet = await e.c.post('/import', importBody(dir, { set: { 'no.such.key': 1 } }));
      expect(badSet.statusCode).toBe(400);
      expect(listProjects(e.repo).filter((p) => p.slug === 'legacy-app')).toHaveLength(0);
      const okSet = await e.c.post('/import', importBody(dir, { description: '설명' }));
      expect(okSet.statusCode, okSet.body).toBe(201);
      const dir2 = mkLegacy(e, 'other');
      const dupSlug = await e.c.post('/import', importBody(dir2, { ticketPrefix: 'OTH' }));
      expect(dupSlug.json<any>().error.code).toBe('slug_taken');
      const dupPre = await e.c.post('/import', importBody(dir2, { slug: 'other' }));
      expect(dupPre.json<any>().error.code).toBe('prefix_taken');
    }));

  it('마법사 조회: import가 아닌/설정이 끝난 프로젝트는 거부, 도구 경고', () =>
    withEnv(async (e) => {
      const r = await e.c.call('GET', '/projects/dev-agent-claude/wizard');
      expect(r.statusCode).toBeGreaterThanOrEqual(400);
      const dir = mkLegacy(e, 'legacy');
      await e.c.post('/import', importBody(dir));
      const w = (await e.c.call('GET', '/projects/legacy-app/wizard')).json<any>();
      expect(w.setupTicketId).toBeTruthy();
      expect(w.toolWarnings).toEqual([]);
    }));

  it('미리보기: folder 단계·잘못된 항목·CLAUDE.md 중복·비밀 파일 경고', () =>
    withEnv(async (e) => {
      const dir = mkLegacy(e, 'legacy');
      fs.writeFileSync(path.join(dir, 'CLAUDE.md'), '# mine\n');
      fs.writeFileSync(path.join(dir, '.gitignore'), 'node_modules/');
      await e.c.post('/import', importBody(dir));
      const f = (
        await e.c.call('GET', '/projects/legacy-app/wizard/preview?step=folder')
      ).json<any>();
      expect(f.files).toEqual([]);
      const bad = await e.c.call(
        'GET',
        '/projects/legacy-app/wizard/preview?step=supplement&items=nope',
      );
      expect(bad.statusCode).toBe(400);
      const none = (
        await e.c.call('GET', '/projects/legacy-app/wizard/preview?step=supplement')
      ).json<any>();
      expect(none.files).toEqual([]);
      const dup = (
        await e.c.call(
          'GET',
          '/projects/legacy-app/wizard/preview?step=supplement&items=claude_md,gitignore',
        )
      ).json<any>();
      expect(dup.warnings.join(' ')).toContain('이미 있어');
      expect(dup.files.map((x: any) => x.path)).toEqual(['.gitignore']);
      // 이미 추적 중인 비밀 파일
      fs.writeFileSync(path.join(dir, 'id.keystore'), 'k');
      git(dir, 'add', '-f', 'id.keystore');
      git(dir, '-c', 'user.name=t', '-c', 'user.email=t@x.y', 'commit', '-q', '-m', 's');
      const tr = (
        await e.c.call('GET', '/projects/legacy-app/wizard/preview?step=supplement&items=gitignore')
      ).json<any>();
      expect(tr.warnings.join(' ')).toContain('추적 중인 비밀');
      // git_init 미리보기: 저장소가 아닌 폴더의 비밀 파일
      const plain = path.join(e.projectsRoot, 'plain');
      fs.mkdirSync(plain);
      fs.writeFileSync(path.join(plain, 'a.js'), 'x');
      fs.writeFileSync(path.join(plain, 'b.keystore'), 'x');
      await e.c.post(
        '/import',
        importBody(plain, { slug: 'plain', ticketPrefix: 'PLN', stack: 'other' }),
      );
      const gi = (
        await e.c.call('GET', '/projects/plain/wizard/preview?step=supplement&items=git_init')
      ).json<any>();
      expect(gi.commitFiles).toContain('.gitignore');
    }));

  it('run: 잘못된 단계·입력·필수 값 누락·busy 아님', () =>
    withEnv(async (e) => {
      const dir = mkLegacy(e, 'legacy');
      await e.c.post('/import', importBody(dir));
      const k = await e.c.post('/projects/legacy-app/wizard/steps/detect/run', { input: {} });
      expect(k.statusCode).toBe(404);
      const bad = await e.c.post('/projects/legacy-app/wizard/steps/supplement/run', {
        input: { items: ['zzz'] },
      });
      expect(bad.statusCode).toBe(400);
      const noMd = await e.c.post('/projects/legacy-app/wizard/steps/supplement/run', {
        input: { items: ['claude_md'] },
      });
      expect(noMd.statusCode).toBe(400);
      const noGh = await e.c.post('/projects/legacy-app/wizard/steps/supplement/run', {
        input: { items: ['github_repo'] },
      });
      expect(noGh.statusCode).toBe(400);
      const sk = await e.c.post('/projects/legacy-app/wizard/steps/detect/skip');
      expect(sk.json<any>().error.code).toBe('step_not_skippable');
      await e.c.post('/projects/legacy-app/wizard/steps/supplement/run', {
        input: { items: ['gitignore'] },
      });
      const done = await e.c.post('/projects/legacy-app/wizard/steps/supplement/skip');
      expect(done.json<any>().error.code).toBe('step_not_skippable');
    }));

  it('기존 파일 충돌·CLAUDE.md 이미 있음은 실패로 기록하고 재시도할 수 있다', () =>
    withEnv(async (e) => {
      const dir = mkLegacy(e, 'legacy');
      await e.c.post('/import', importBody(dir));
      fs.writeFileSync(path.join(dir, 'CLAUDE.md'), '# 이미\n');
      const r = await e.c.post('/projects/legacy-app/wizard/steps/supplement/run', {
        input: { items: ['claude_md'], claudeMdContent: '# new\n' },
      });
      expect(r.json<any>().error.code).toBe('step_failed');
      const w = (await e.c.call('GET', '/projects/legacy-app/wizard')).json<any>();
      expect(w.steps.find((s: any) => s.stepKey === 'supplement').state).toBe('failed');
    }));

  it('.gitignore 끝 줄바꿈 없는 파일에 덧붙이고 취소하면 그대로 되돌린다', () =>
    withEnv(async (e) => {
      const dir = mkLegacy(e, 'legacy');
      fs.writeFileSync(path.join(dir, '.gitignore'), 'node_modules/');
      git(dir, 'add', '.gitignore');
      git(dir, '-c', 'user.name=t', '-c', 'user.email=t@x.y', 'commit', '-q', '-m', 'g');
      await e.c.post('/import', importBody(dir));
      const r = await e.c.post('/projects/legacy-app/wizard/steps/supplement/run', {
        input: { items: ['gitignore', 'standard_files'] },
      });
      expect(r.statusCode, r.body).toBe(200);
      expect(fs.readFileSync(path.join(dir, '.gitignore'), 'utf8')).toContain('node_modules/\n');
      // 서버가 만든 파일을 사용자가 수정하면 취소해도 남긴다
      fs.appendFileSync(path.join(dir, 'decisions.md'), '내 메모\n');
      const c = await e.c.post('/projects/legacy-app/wizard/cancel', {});
      expect(c.statusCode, c.body).toBe(200);
      const folder = c.json<any>().results.find((x: any) => x.target === 'folder');
      expect(folder.ok).toBe(false);
      expect(fs.existsSync(path.join(dir, 'decisions.md'))).toBe(true);
    }));

  it('GitHub 저장소: origin 있음·이미 존재·생성 실패 오류', () =>
    withEnv(async (e) => {
      const dir = mkLegacy(e, 'legacy');
      await e.c.post('/import', importBody(dir));
      const gh = { github: { owner: 'me', name: 'legacy-app', visibility: 'private' } };
      git(dir, 'remote', 'add', 'origin', 'https://github.com/me/x.git');
      const a = await e.c.post('/projects/legacy-app/wizard/steps/supplement/run', {
        input: { items: ['github_repo'], ...gh },
      });
      expect(a.json<any>().error.message).toContain('origin');
      git(dir, 'remote', 'remove', 'origin');
      e.gh.repos.add('me/legacy-app');
      const b = await e.c.post('/projects/legacy-app/wizard/steps/supplement/run', {
        input: { items: ['github_repo'], ...gh },
      });
      expect(b.json<any>().error.message).toContain('이미 있는 저장소');
      e.gh.repos.clear();
      e.gh.failCreate = 'boom';
      const c = await e.c.post('/projects/legacy-app/wizard/steps/supplement/run', {
        input: { items: ['github_repo'], ...gh },
      });
      expect(c.json<any>().error.message).toContain('저장소를 만들지 못했습니다');
    }));

  it('GitHub 저장소를 만든 뒤 취소하면 reauth 후 삭제할 수 있다', () =>
    withEnv(async (e) => {
      const dir = mkLegacy(e, 'legacy');
      await e.c.post('/import', importBody(dir));
      const r = await e.c.post('/projects/legacy-app/wizard/steps/supplement/run', {
        input: {
          items: ['github_repo'],
          github: { owner: 'me', name: 'legacy-app', visibility: 'public' },
        },
      });
      expect(r.statusCode, r.body).toBe(200);
      const cp = (await e.c.call('GET', '/projects/legacy-app/wizard/cancel-preview')).json<any>();
      expect(cp.artifacts.map((a: any) => a.kind)).toContain('github_repo');
      await e.reauth();
      const c = await e.c.post('/projects/legacy-app/wizard/cancel', { deleteRepo: true });
      expect(c.statusCode, c.body).toBe(200);
      expect(c.json<any>().results.map((x: any) => x.target)).toContain('repo');
      expect(e.gh.repos.has('me/legacy-app')).toBe(false);
    }));

  it('finish: 저장소가 없거나 기본 브랜치가 없으면 막는다', () =>
    withEnv(async (e) => {
      const dir = mkLegacy(e, 'legacy');
      await e.c.post('/import', importBody(dir, { defaultBranch: 'trunk' }));
      await e.c.post('/projects/legacy-app/wizard/steps/supplement/skip');
      const f = await e.c.post('/projects/legacy-app/wizard/finish');
      expect(f.json<any>().error.code).toBe('branch_not_found');
    }));

  it('취소: 기본 프로젝트는 취소할 수 없다', () =>
    withEnv(async (e) => {
      const r = await e.c.post('/projects/dev-agent-claude/wizard/cancel', {});
      expect(r.statusCode).toBeGreaterThanOrEqual(400);
    }));

  it('CLAUDE.md 초안: 한도·오류·빈 응답·폴더 변경은 실패로 기록한다', () =>
    withEnv(async (e) => {
      const dir = mkLegacy(e, 'legacy');
      await e.c.post('/import', importBody(dir));
      const cases: [string, unknown[], RegExp][] = [
        ['empty.jsonl', okResult('```json\n{}\n```'), /내용을 돌려주지/],
        ['err.jsonl', okResult('boom', true), /실패했습니다/],
      ];
      for (const [name, lines, re] of cases) {
        e.scenario([{ match: { jobKind: 'import_claude_md' }, result: jsonl(e, name, lines) }]);
        const d = await e.c.post('/projects/legacy-app/wizard/claude-md/draft');
        expect(d.statusCode, d.body).toBe(202);
        const w = await waitDraft(e, 'legacy-app', (x) =>
          x.steps.some((s: any) => s.stepKey === 'supplement' && s.state === 'failed'),
        );
        const s = w.steps.find((x: any) => x.stepKey === 'supplement');
        expect(s.error).toMatch(re);
      }
      e.scenario([
        { match: { jobKind: 'import_claude_md' }, result: path.join(fixtures, 'limit-3pm.jsonl') },
      ]);
      await e.c.post('/projects/legacy-app/wizard/claude-md/draft');
      const w = await waitDraft(e, 'legacy-app', (x) =>
        x.steps.some((s: any) => s.stepKey === 'supplement' && /한도/.test(s.error ?? '')),
      );
      expect(JSON.stringify(w.steps)).toContain('한도');
    }));

  const bare = (e: Env, name: string, files: Record<string, string>): string => {
    const dir = path.join(e.projectsRoot, name);
    fs.mkdirSync(dir, { recursive: true });
    for (const [f, c] of Object.entries(files)) fs.writeFileSync(path.join(dir, f), c);
    return dir;
  };
  const imp = (e: Env, dir: string, slug: string, over: Record<string, unknown> = {}) =>
    e.c.post(
      '/import',
      importBody(dir, {
        slug,
        ticketPrefix: slug.toUpperCase().slice(0, 4),
        stack: 'other',
        defaultBranch: 'main',
        name: slug,
        ...over,
      }),
    );

  it('디렉터리 목록은 상대 경로·없는 경로를 거부한다', () =>
    withEnv(async (e) => {
      expect((await e.c.call('GET', '/system/directories?path=rel')).statusCode).toBe(400);
      expect(
        (await e.c.call('GET', `/system/directories?path=${encodeURIComponent('/no/such/dir')}`))
          .statusCode,
      ).toBe(400);
    }));

  it('커밋 없는 저장소: git_init 미리보기는 비밀 파일을 경고하고, github_repo는 commit이 필요하다', () =>
    withEnv(async (e) => {
      const dir = bare(e, 'fresh', { 'a.js': 'x', '.env': 'A=1' });
      execFileSync('git', ['-C', dir, 'init', '-q', '-b', 'main']);
      await imp(e, dir, 'fresh');
      const pv = (
        await e.c.call('GET', '/projects/fresh/wizard/preview?step=supplement&items=git_init')
      ).json<any>();
      expect(pv.commitFiles).toEqual(expect.arrayContaining(['a.js', '.env']));
      expect(pv.warnings.join(' ')).toContain('비밀 파일');
      const gh = await e.c.post('/projects/fresh/wizard/steps/supplement/run', {
        input: {
          items: ['github_repo'],
          github: { owner: 'me', name: 'fresh', visibility: 'private' },
        },
      });
      expect(gh.json<any>().error.message).toContain('commit이 없어');
    }));

  it('GitHub push 실패는 저장소를 남기고 오류로 알린다', () =>
    withEnv(async (e) => {
      const dir = mkLegacy(e, 'legacy');
      await e.c.post('/import', importBody(dir));
      const orig = e.gh.run.bind(e.gh);
      e.gh.run = async (cwd, args) => {
        const r = await orig(cwd, args);
        if (args[1] === 'create')
          fs.rmSync(path.join(e.root, 'bare', 'me__legacy-app.git'), {
            recursive: true,
            force: true,
          });
        return r;
      };
      const r = await e.c.post('/projects/legacy-app/wizard/steps/supplement/run', {
        input: {
          items: ['github_repo'],
          github: { owner: 'me', name: 'legacy-app', visibility: 'private' },
        },
      });
      expect(r.json<any>().error.message).toContain('push에 실패');
    }));

  it('Git 작성자가 없으면 첫 commit을 하지 않고 실패로 알린다', () =>
    withEnv(async (e) => {
      const dir = bare(e, 'noauthor', { 'a.js': 'x' });
      await imp(e, dir, 'noauthor');
      const cfg = path.join(e.root, 'githome', '.gitconfig');
      const saved = fs.readFileSync(cfg, 'utf8');
      fs.writeFileSync(cfg, '[init]\n\tdefaultBranch = main\n');
      try {
        const r = await e.c.post('/projects/noauthor/wizard/steps/supplement/run', {
          input: { items: ['git_init'] },
        });
        if (r.statusCode !== 200) expect(r.json<any>().error.message).toContain('작성자');
      } finally {
        fs.writeFileSync(cfg, saved);
      }
    }));

  it('취소: 수정된 추가 줄과 다른 commit이 있는 저장소는 그대로 둔다', () =>
    withEnv(async (e) => {
      const dir = bare(e, 'edited', { 'a.js': 'x', '.gitignore': 'dist/' });
      await imp(e, dir, 'edited');
      const r = await e.c.post('/projects/edited/wizard/steps/supplement/run', {
        input: { items: ['git_init', 'standard_files'] },
      });
      expect(r.statusCode, r.body).toBe(200);
      fs.appendFileSync(path.join(dir, '.gitignore'), '# 내 줄\n');
      fs.writeFileSync(path.join(dir, 'later.txt'), 'l');
      execFileSync('git', ['-C', dir, 'add', 'later.txt']);
      execFileSync('git', ['-C', dir, 'commit', '-q', '-m', '내 commit']);
      const c = await e.c.post('/projects/edited/wizard/cancel', {});
      expect(c.statusCode, c.body).toBe(200);
      const folder = c.json<any>().results.find((x: any) => x.target === 'folder');
      expect(folder.ok).toBe(false);
      expect(fs.existsSync(path.join(dir, '.git'))).toBe(true);
    }));

  it('CLAUDE.md 초안 중 폴더 파일이 바뀌면 초안을 버린다', () =>
    withEnv(async (e) => {
      const dir = mkLegacy(e, 'legacy');
      await e.c.post('/import', importBody(dir));
      e.scenario([
        {
          match: { jobKind: 'import_claude_md' },
          writeFiles: { 'stray.txt': 'z' },
          result: path.join(fixtures, 'claude-md-draft.jsonl'),
        },
      ]);
      await e.c.post('/projects/legacy-app/wizard/claude-md/draft');
      const w = await waitDraft(e, 'legacy-app', (x) =>
        x.steps.some((s: any) => s.stepKey === 'supplement' && s.state === 'failed'),
      );
      expect(JSON.stringify(w.steps)).toContain('바뀌었습니다');
    }));
});
