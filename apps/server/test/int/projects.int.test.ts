/* eslint-disable @typescript-eslint/no-explicit-any -- 응답 JSON을 느슨하게 읽는 시험 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { LightMyRequestResponse } from 'fastify';
import { describe, expect, it } from 'vitest';
import { FakeClock } from '../../src/adapters/host/clock.js';
import { SequentialIdGen } from '../../src/adapters/host/id-gen.js';
import { FakeNotifier } from '../../src/adapters/host/sd-notify.js';
import type { GhCli } from '../../src/adapters/git/index.js';
import type { GitResult } from '../../src/adapters/git/git-cli.js';
import { FakeLockProbe } from '../../src/adapters/process/flock.js';
import type { ServerEnv } from '../../src/config/index.js';
import {
  createProject,
  createTicket,
  enqueueJob,
  getProject,
  listNotifications,
  listProjects,
  markJobRunning,
  setSetting,
} from '../../src/db/repos/index.js';
import { ensureSystemProject } from '../../src/engine/system-project.js';
import { SystemGitCli } from '../../src/adapters/git/index.js';
import { createAdminAccount } from '../../src/http/auth/account.js';
import { totpCode } from '../../src/http/auth/totp.js';
import { startServer, type RunningServer } from '../../src/main.js';
import { getTestRoot } from '../harness/test-root.js';

// Step 26: 프로젝트 CRUD·설정·비밀정보·삭제·기본 프로젝트(03 1~3·7·8절, 12 4.1·4.4절, 16 2.9절).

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
  scopes = 'Token scopes: repo, delete_repo';
  failDelete = false;
  async run(_cwd: string, args: readonly string[]): Promise<GitResult> {
    this.calls.push([...args]);
    if (args[0] === 'auth') return { code: 0, stdout: this.scopes, stderr: '', timedOut: false };
    if (args[0] === 'repo' && args[1] === 'delete') {
      return { code: this.failDelete ? 1 : 0, stdout: '', stderr: '', timedOut: false };
    }
    return { code: 0, stdout: '', stderr: '', timedOut: false };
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
  const root = path.join(getTestRoot().root, `projects-int-${++n}`);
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
  const gh = new FakeGh();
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

const mkProject = (e: Env, slug = 'shop', prefix = 'SHOP', extra: Record<string, unknown> = {}) =>
  createProject(e.repo, {
    slug,
    ticketPrefix: prefix,
    name: slug.toUpperCase(),
    stack: 'node',
    folderPath: e.mkFolder(slug),
    status: 'active',
    createdVia: 'onboarding',
    ...extra,
  });

describe('기본 프로젝트 자동 등록(03 8.1절, FR-PRJ-16)', () => {
  it('기동하면 SYSTEM_REPO_PATH가 slug dev-agent-claude·접두어 DEV로 active 등록되고 폴더는 건드리지 않는다', () =>
    withEnv(async (e) => {
      const before = fs.readdirSync(e.sysRepo).sort();
      const list = (await e.c.call('GET', '/projects')).json<{ items: any[] }>().items;
      expect(list).toHaveLength(1);
      expect(list[0]).toMatchObject({
        slug: 'dev-agent-claude',
        ticketPrefix: 'DEV',
        status: 'active',
        isSystem: true,
        stack: 'node',
      });
      expect(fs.readdirSync(e.sysRepo).sort()).toEqual(before);
      // 고정 값·명령 초기값(03 8.2절)이 프로젝트 계층에 있다
      const items = (await e.c.call('GET', '/projects/dev-agent-claude/settings')).json<{
        items: any[];
      }>().items;
      const by = (k: string) => items.find((i) => i.key === k);
      expect(by('git.defaultBranch')).toMatchObject({ value: 'main', locked: true });
      expect(by('exclusiveTests')).toMatchObject({ value: true, locked: true });
      expect(by('testCommand')).toMatchObject({
        value: 'npm test',
        locked: false,
        requiresReauth: true,
      });
    }));

  it('여러 번 실행해도 1개이고, 경로가 없으면 setup으로 등록하며 action_required 알림 1회', () =>
    withEnv(
      async (e) => {
        const sys = listProjects(e.repo);
        expect(sys).toHaveLength(1);
        expect(sys[0]).toMatchObject({ status: 'setup', isSystem: 1 });
        const deps = {
          repo: e.repo,
          git: new SystemGitCli(),
          lockProbe: e.locks,
          systemRepoPath: e.sysRepo,
          releaseDir: path.join(e.home, 'apps', 'devserver'),
        };
        expect((await ensureSystemProject(deps)).outcome).toBe('exists');
        expect(listProjects(e.repo)).toHaveLength(1);
        const notes = listNotifications(e.repo, {}).filter((x) => x.event === 'action_required');
        expect(notes).toHaveLength(1);
        // 저장소가 생기고 "다시 점검"하면 active
        gitInit(e.sysRepo);
        const r = await e.c.post('/projects/dev-agent-claude/check');
        expect(r.statusCode, r.body).toBe(200);
        expect(r.json().checkResult.ok).toBe(true);
        expect(getProject(e.repo, sys[0]!.id)!.status).toBe('active');
      },
      { systemRepo: false },
    ));

  it('같은 경로의 일반 프로젝트는 기본 프로젝트로 승격하고(slug·접두어·보관 상태 처리), 다른 경로가 slug를 쓰면 등록하지 않는다', () =>
    withEnv(
      async (e) => {
        gitInit(e.sysRepo);
        const deps = {
          repo: e.repo,
          git: new SystemGitCli(),
          lockProbe: e.locks,
          systemRepoPath: e.sysRepo,
          releaseDir: path.join(e.home, 'apps', 'devserver'),
        };
        // 부팅 때 setup으로 등록된 기본 프로젝트를 치우고 시나리오를 만든다
        e.s.db.sqlite.prepare('DELETE FROM settings').run();
        e.s.db.sqlite.prepare('DELETE FROM notifications').run();
        e.s.db.sqlite.prepare('DELETE FROM projects').run();
        const general = createProject(e.repo, {
          slug: 'mine',
          ticketPrefix: 'MINE',
          name: 'mine',
          stack: 'other',
          folderPath: e.sysRepo,
          status: 'archived',
          createdVia: 'import',
        });
        const r = await ensureSystemProject(deps);
        expect(r.outcome).toBe('promoted');
        expect(getProject(e.repo, general.id)).toMatchObject({
          isSystem: 1,
          slug: 'mine',
          ticketPrefix: 'MINE',
          status: 'active',
        });

        e.s.db.sqlite.prepare('DELETE FROM settings').run();
        e.s.db.sqlite.prepare('DELETE FROM projects').run();
        createProject(e.repo, {
          slug: 'dev-agent-claude',
          ticketPrefix: 'XX',
          name: '다른 것',
          stack: 'node',
          folderPath: path.join(e.projectsRoot, 'other'),
          status: 'active',
          createdVia: 'import',
        });
        expect((await ensureSystemProject(deps)).outcome).toBe('conflict');
        expect(listProjects(e.repo).filter((p) => p.isSystem === 1)).toHaveLength(0);
        expect(listNotifications(e.repo, {}).some((x) => x.title.includes('다른 것'))).toBe(true);
      },
      { systemRepo: false },
    ));

  it('실행본 폴더와 겹치는 경로는 등록하지 않는다(SEC-24)', () =>
    withEnv(
      async (e) => {
        e.s.db.sqlite.prepare('DELETE FROM notifications').run();
        e.s.db.sqlite.prepare('DELETE FROM settings').run();
        e.s.db.sqlite.prepare('DELETE FROM projects').run();
        const rel = path.join(e.home, 'apps', 'devserver');
        gitInit(rel);
        const r = await ensureSystemProject({
          repo: e.repo,
          git: new SystemGitCli(),
          lockProbe: e.locks,
          systemRepoPath: rel,
          releaseDir: rel,
        });
        expect(r.outcome).toBe('release_dir');
        expect(listProjects(e.repo)).toHaveLength(0);
      },
      { systemRepo: false },
    ));

  it('삭제·보관·삭제 미리보기·stack 변경·고정 설정 변경은 재인증과 관계없이 409 system_project이고 다른 항목도 저장하지 않는다', () =>
    withEnv(async (e) => {
      await e.reauth();
      for (const [m, u, b] of [
        ['POST', '/projects/dev-agent-claude/archive', { stopRunning: true }],
        [
          'POST',
          '/projects/dev-agent-claude/delete',
          { confirmSlug: 'dev-agent-claude', deleteFolder: false, deleteRepo: false },
        ],
      ] as const) {
        const r = m === 'POST' ? await e.c.post(u, b) : await e.c.call(m, u, b);
        expect(r.statusCode, r.body).toBe(409);
        expect(r.json().error.code).toBe('system_project');
      }
      const prev = await e.c.call('GET', '/projects/dev-agent-claude/deletion-preview');
      expect(prev.json().error.code).toBe('system_project');
      const st = await e.c.patch('/projects/dev-agent-claude', { stack: 'flutter', name: '바뀜' });
      expect(st.statusCode).toBe(409);
      expect((await e.c.call('GET', '/projects/dev-agent-claude')).json().name).toBe(
        'dev-agent-claude',
      );
      const lock = await e.c.patch('/projects/dev-agent-claude/settings', {
        set: { 'git.mergeMode': 'pr', maxRetries: 5 },
      });
      expect(lock.statusCode, lock.body).toBe(409);
      expect(lock.json().error.code).toBe('system_project');
      const items = (await e.c.call('GET', '/projects/dev-agent-claude/settings')).json<{
        items: any[];
      }>().items;
      expect(items.find((i) => i.key === 'maxRetries')!.value).toBe(2);
      expect(getProject(e.repo, listProjects(e.repo)[0]!.id)!.status).toBe('active');
    }));

  it('기본 프로젝트의 서버 재시작·중지 명령은 400 command_denied이고, 명령 변경은 재인증이 필요하다', () =>
    withEnv(async (e) => {
      const noAuth = await e.c.patch('/projects/dev-agent-claude/settings', {
        set: { buildCommand: 'npm run build' },
      });
      expect(noAuth.statusCode).toBe(403);
      expect(noAuth.json().error.code).toBe('reauth_required');
      await e.reauth();
      const bad = await e.c.patch('/projects/dev-agent-claude/settings', {
        set: { testCommand: 'sudo systemctl restart devserver' },
      });
      expect(bad.statusCode, bad.body).toBe(400);
      expect(bad.json().error.code).toBe('command_denied');
      const ok = await e.c.patch('/projects/dev-agent-claude/settings', {
        set: { testCommand: 'npm run test:all' },
      });
      expect(ok.statusCode, ok.body).toBe(200);
      expect(ok.json<{ items: any[] }>().items.find((i) => i.key === 'testCommand')!.value).toBe(
        'npm run test:all',
      );
    }));
});

describe('프로젝트 목록·조회·수정(12 4.1절, FR-PRJ-2~4)', () => {
  it('목록은 기본으로 setup·active만, includeArchived로 보관 포함, q로 이름·slug 검색, 티켓 수를 센다', () =>
    withEnv(async (e) => {
      const a = mkProject(e, 'shop', 'SHOP');
      mkProject(e, 'blog', 'BLOG', { status: 'archived' });
      createTicket(e.repo, { projectId: a.id, type: 'issue', title: 't', origin: 'admin' });
      const def = (await e.c.call('GET', '/projects'))
        .json<{ items: any[] }>()
        .items.map((p) => p.slug);
      expect(def).toContain('shop');
      expect(def).not.toContain('blog');
      const all = (await e.c.call('GET', '/projects?includeArchived=true'))
        .json<{ items: any[] }>()
        .items.map((p) => p.slug);
      expect(all).toContain('blog');
      const q = (await e.c.call('GET', '/projects?q=SHO')).json<{ items: any[] }>().items;
      expect(q.map((p) => p.slug)).toEqual(['shop']);
      expect(q[0]).toMatchObject({
        openTicketCount: 1,
        waitingCount: 0,
        remoteConnected: false,
        isSystem: false,
      });
    }));

  it('상세는 ETag를 주고 PATCH는 If-Match 필수(428)·불일치 412·불변 필드 400 immutable_field', () =>
    withEnv(async (e) => {
      mkProject(e);
      const g = await e.c.call('GET', '/projects/shop');
      expect(g.statusCode).toBe(200);
      const etag = String(g.headers.etag);
      const none = await e.c.call('PATCH', '/projects/shop', { name: 'x' });
      expect(none.statusCode).toBe(428);
      const stale = await e.c.call('PATCH', '/projects/shop', { name: 'x' }, { 'if-match': '"1"' });
      expect(stale.statusCode).toBe(412);
      for (const f of ['slug', 'folderPath', 'ticketPrefix']) {
        const r = await e.c.call('PATCH', '/projects/shop', { [f]: 'zzz' }, { 'if-match': etag });
        expect(r.statusCode, r.body).toBe(400);
        expect(r.json().error.code).toBe('immutable_field');
      }
      const long = await e.c.call(
        'PATCH',
        '/projects/shop',
        { name: 'x'.repeat(61) },
        { 'if-match': etag },
      );
      expect(long.statusCode).toBe(400);
      const ok = await e.c.call(
        'PATCH',
        '/projects/shop',
        { name: '쇼핑', description: '설명', stack: 'flutter' },
        { 'if-match': etag },
      );
      expect(ok.statusCode, ok.body).toBe(200);
      expect(ok.json()).toMatchObject({
        name: '쇼핑',
        description: '설명',
        stack: 'flutter',
        slug: 'shop',
      });
      expect(String(ok.headers.etag)).not.toBe(etag);
    }));

  it('폴더 점검: 소실된 폴더는 경고를 돌려주고, 정상 폴더는 브랜치·미커밋 수·락을 보고한다', () =>
    withEnv(async (e) => {
      const p = mkProject(e);
      fs.writeFileSync(path.join(p.folderPath, 'a.txt'), 'x');
      e.locks.states.set(path.join(p.folderPath, '.claude-plan-logs/run_plan.lock'), 'busy');
      const ok = (await e.c.post('/projects/shop/check')).json<{ checkResult: any }>().checkResult;
      expect(ok).toMatchObject({
        folderExists: true,
        isGitRepo: true,
        defaultBranch: 'main',
        uncommittedCount: 1,
        scriptLocked: true,
        ok: true,
      });
      fs.rmSync(p.folderPath, { recursive: true });
      const gone = (await e.c.post('/projects/shop/check')).json<{ checkResult: any }>()
        .checkResult;
      expect(gone).toMatchObject({ folderExists: false, ok: false });
      expect(gone.warnings.length).toBeGreaterThan(0);
      expect((await e.c.call('GET', '/projects/shop')).json().checkResult.ok).toBe(false);
    }));

  it('보관·해제: 실행 중이면 409 job_running(stopRunning=true면 중지 요청), 해제는 active만 가능', () =>
    withEnv(async (e) => {
      const p = mkProject(e);
      const t = createTicket(e.repo, {
        projectId: p.id,
        type: 'issue',
        title: 't',
        origin: 'admin',
      });
      const job = enqueueJob(e.repo, {
        projectId: p.id,
        ticketId: t.id,
        kind: 'implement',
        resource: 'ai',
        persona: 'impl_general',
      });
      markJobRunning(e.repo, job.id);
      const busy = await e.c.post('/projects/shop/archive', { stopRunning: false });
      expect(busy.statusCode).toBe(409);
      expect(busy.json().error.code).toBe('job_running');
      const stopped: string[] = [];
      e.s.bus.subscribe((ev) => {
        if (ev.type === 'job.stop_requested') stopped.push((ev.data as any).jobId);
      });
      const ok = await e.c.post('/projects/shop/archive', { stopRunning: true });
      expect(ok.statusCode, ok.body).toBe(200);
      expect(ok.json().status).toBe('archived');
      expect(stopped).toEqual([job.id]);
      expect(
        (await e.c.post('/projects/shop/archive', { stopRunning: true })).json().error.code,
      ).toBe('invalid_project_status');
      const up = await e.c.post('/projects/shop/unarchive');
      expect(up.json().status).toBe('active');
      expect((await e.c.post('/projects/shop/unarchive')).json().error.code).toBe(
        'invalid_project_status',
      );
    }));
});

describe('설정(12 4.4절, FR-PRJ-5)', () => {
  it('조회는 유효 값·출처·상속 값·적용 시점을 주고, set/unset은 저장·상속 복귀한다', () =>
    withEnv(async (e) => {
      mkProject(e);
      const g = await e.c.call('GET', '/projects/shop/settings');
      const item = (res: LightMyRequestResponse, k: string) =>
        res.json<{ items: any[] }>().items.find((i) => i.key === k);
      expect(item(g, 'maxRetries')).toMatchObject({
        value: 2,
        source: 'default',
        inheritedValue: 2,
        overridable: true,
        applies: 'A1',
        requiresReauth: false,
        locked: false,
      });
      expect(item(g, 'maxConcurrentRuns')).toBeUndefined(); // 전역 전용 키는 프로젝트 목록에 없다
      const gl = await e.c.patch('/settings', { set: { maxRetries: 4 } });
      expect(gl.statusCode, gl.body).toBe(200);
      const pj = await e.c.patch('/projects/shop/settings', {
        set: { maxRetries: 6, model: 'sonnet' },
      });
      expect(pj.statusCode, pj.body).toBe(200);
      expect(item(pj, 'maxRetries')).toMatchObject({
        value: 6,
        source: 'project',
        inheritedValue: 4,
      });
      const back = await e.c.patch('/projects/shop/settings', { set: {}, unset: ['maxRetries'] });
      expect(item(back, 'maxRetries')).toMatchObject({ value: 4, source: 'global' });
      expect(item(back, 'model')).toMatchObject({ value: 'sonnet', source: 'project' });
    }));

  it('하나라도 틀리면 전체 미저장: key_not_allowed·값 형식·교차 조건·If-Match', () =>
    withEnv(async (e) => {
      mkProject(e);
      const bad = await e.c.patch('/projects/shop/settings', {
        set: { maxRetries: 3, nope: 1, maxConcurrentRuns: 3 },
      });
      expect(bad.statusCode).toBe(400);
      expect(bad.json().error.code).toBe('key_not_allowed');
      expect(
        bad
          .json()
          .error.details.map((d: any) => d.path)
          .sort(),
      ).toEqual(['maxConcurrentRuns', 'nope']);
      const range = await e.c.patch('/projects/shop/settings', {
        set: { maxRetries: 3, 'maxTurns.step': 999 },
      });
      expect(range.statusCode).toBe(400);
      expect(range.json().error.code).toBe('validation_failed');
      const items = (await e.c.call('GET', '/projects/shop/settings')).json<{ items: any[] }>()
        .items;
      expect(items.find((i) => i.key === 'maxRetries')!.value).toBe(2);
      const nul = await e.c.patch('/projects/shop/settings', { set: { model: null } });
      expect(nul.statusCode).toBe(400);
      const both = await e.c.patch('/projects/shop/settings', {
        set: { maxRetries: 1 },
        unset: ['maxRetries'],
      });
      expect(both.statusCode).toBe(400);
      expect(
        (await e.c.call('PATCH', '/projects/shop/settings', { set: { maxRetries: 1 } })).statusCode,
      ).toBe(428);
      expect(
        (
          await e.c.call(
            'PATCH',
            '/projects/shop/settings',
            { set: { maxRetries: 1 } },
            { 'if-match': '"stale"' },
          )
        ).statusCode,
      ).toBe(412);
      // 자원 임계값 대소 관계
      const cross = await e.c.patch('/settings', { set: { 'resources.memory.pauseGiB': 10 } });
      expect(cross.statusCode).toBe(400);
    }));

  it('재인증 키는 403 reauth_required, 재인증 뒤 저장되고 감사 기록이 남는다. allowedRoots 위반은 path_denied', () =>
    withEnv(async (e) => {
      mkProject(e);
      const r1 = await e.c.patch('/projects/shop/settings', { set: { testCommand: 'npm test' } });
      expect(r1.statusCode).toBe(403);
      expect(r1.json().error.code).toBe('reauth_required');
      await e.reauth();
      const r2 = await e.c.patch('/projects/shop/settings', { set: { testCommand: 'npm run t' } });
      expect(r2.statusCode, r2.body).toBe(200);
      const audit = e.s.db.sqlite
        .prepare("SELECT action, result FROM audit_logs WHERE action = 'settings.update'")
        .all();
      expect(audit).toHaveLength(1);
      const p = await e.c.patch('/settings', { set: { allowedRoots: ['/'] } });
      expect(p.statusCode, p.body).toBe(400);
      expect(p.json().error.code).toBe('path_denied');
    }));

  it('git.defaultBranch는 존재하는 브랜치만(branch_not_found), pr 방식은 GitHub 원격 필요(github_required)', () =>
    withEnv(async (e) => {
      mkProject(e);
      const nb = await e.c.patch('/projects/shop/settings', {
        set: { 'git.defaultBranch': 'nope' },
      });
      expect(nb.json().error.code).toBe('branch_not_found');
      const okb = await e.c.patch('/projects/shop/settings', {
        set: { 'git.defaultBranch': 'main' },
      });
      expect(okb.statusCode, okb.body).toBe(200);
      const pr = await e.c.patch('/projects/shop/settings', { set: { 'git.mergeMode': 'pr' } });
      expect(pr.statusCode).toBe(400);
      expect(pr.json().error.code).toBe('github_required');
    }));

  it('티켓 설정은 티켓 계층 키만 허용하고, 종료된 티켓은 409 ticket_closed', () =>
    withEnv(async (e) => {
      const p = mkProject(e);
      const t = createTicket(e.repo, {
        projectId: p.id,
        type: 'issue',
        title: 't',
        origin: 'admin',
      });
      const ok = await e.c.patch(`/tickets/${t.key}/settings`, { set: { maxRetries: 5 } });
      expect(ok.statusCode, ok.body).toBe(200);
      const bad = await e.c.patch(`/tickets/${t.key}/settings`, {
        set: { permissionStrategy: 'auto' },
      });
      expect(bad.json().error.code).toBe('key_not_allowed');
      e.s.db.sqlite
        .prepare("UPDATE tickets SET status='canceled', resolution='canceled' WHERE id=?")
        .run(t.id);
      const closed = await e.c.patch(`/tickets/${t.key}/settings`, { set: { maxRetries: 1 } });
      expect(closed.statusCode).toBe(409);
      expect(closed.json().error.code).toBe('ticket_closed');
    }));

  it('설정 변경은 SSE 이벤트를 낸다', () =>
    withEnv(async (e) => {
      mkProject(e);
      const seen: string[] = [];
      e.s.bus.subscribe((ev) => seen.push(ev.type));
      await e.c.patch('/projects/shop/settings', { set: { maxRetries: 1 } });
      expect(seen).toContain('settings.updated');
    }));
});

describe('비밀정보(12 4.4절, SEC-28·31)', () => {
  it('등록은 재인증, 응답·목록에 원문이 없고 DB에는 암호문만 있으며, 삭제하면 미설정이 된다', () =>
    withEnv(async (e) => {
      const p = mkProject(e);
      const put = () =>
        e.c.call('PUT', '/projects/shop/secrets/android_store_password', {
          value: 'sup3r-secret-pw',
        });
      expect((await put()).json().error.code).toBe('reauth_required');
      await e.reauth();
      expect((await put()).statusCode).toBe(204);
      const list = await e.c.call('GET', '/projects/shop/secrets');
      expect(list.body).not.toContain('sup3r-secret-pw');
      expect(
        list.json<{ items: any[] }>().items.find((i) => i.name === 'android_store_password'),
      ).toMatchObject({ configured: true, storage: 'db' });
      const raw = e.s.db.sqlite
        .prepare('SELECT ciphertext FROM secret_refs WHERE project_id = ?')
        .get(p.id) as { ciphertext: Buffer };
      expect(raw.ciphertext.includes(Buffer.from('sup3r-secret-pw'))).toBe(false);
      expect(
        (await e.c.call('DELETE', '/projects/shop/secrets/android_store_password')).statusCode,
      ).toBe(204);
      expect(
        (await e.c.call('GET', '/projects/shop/secrets'))
          .json<{ items: any[] }>()
          .items.find((i) => i.name === 'android_store_password')!.configured,
      ).toBe(false);
    }));

  it('이름·형식 검사: 모르는 이름 404, 서비스 계정 JSON이 아니면 400 invalid_secret_file, 전역 목록은 server.env 설정 여부만', () =>
    withEnv(async (e) => {
      mkProject(e);
      await e.reauth();
      expect(
        (await e.c.call('PUT', '/projects/shop/secrets/other', { value: 'x' })).statusCode,
      ).toBe(404);
      const bad = await e.c.call('PUT', '/projects/shop/secrets/play_service_account', {
        value: 'not json',
      });
      expect(bad.statusCode).toBe(400);
      expect(bad.json().error.code).toBe('invalid_secret_file');
      const good = await e.c.call('PUT', '/projects/shop/secrets/play_service_account', {
        value: JSON.stringify({ client_email: 'a@b', private_key: 'k' }),
      });
      expect(good.statusCode, good.body).toBe(204);
      const g = (await e.c.call('GET', '/secrets')).json<{ items: any[] }>().items;
      expect(g.find((i) => i.name === 'VAPID_PRIVATE_KEY')).toMatchObject({
        configured: true,
        storage: 'env',
      });
      expect(JSON.stringify(g)).not.toContain('priv');
    }));
});

describe('프로젝트 삭제(03 3절, 16 2.9절)', () => {
  it('slug 확인 불일치는 400, 실행 중 작업이 있으면 409 job_running(아무것도 삭제하지 않음, ERR-DEL-4)', () =>
    withEnv(async (e) => {
      const p = mkProject(e);
      const bad = await e.c.post('/projects/shop/delete', {
        confirmSlug: 'shopp',
        deleteFolder: false,
        deleteRepo: false,
      });
      expect(bad.statusCode).toBe(400);
      const t = createTicket(e.repo, {
        projectId: p.id,
        type: 'issue',
        title: 't',
        origin: 'admin',
      });
      const job = enqueueJob(e.repo, {
        projectId: p.id,
        ticketId: t.id,
        kind: 'implement',
        resource: 'ai',
        persona: 'impl_general',
      });
      markJobRunning(e.repo, job.id);
      const r = await e.c.post('/projects/shop/delete', {
        confirmSlug: 'shop',
        deleteFolder: false,
        deleteRepo: false,
      });
      expect(r.statusCode).toBe(409);
      expect(r.json().error.code).toBe('job_running');
      expect(getProject(e.repo, p.id)!.status).toBe('active');
      expect(fs.existsSync(p.folderPath)).toBe(true);
    }));

  it('기본은 서버 등록만 삭제: 폴더·저장소는 남고, 목록·조회에서 사라지며 대기 작업은 취소된다', () =>
    withEnv(async (e) => {
      const p = mkProject(e);
      const t = createTicket(e.repo, {
        projectId: p.id,
        type: 'issue',
        title: 't',
        origin: 'admin',
      });
      const job = enqueueJob(e.repo, {
        projectId: p.id,
        ticketId: t.id,
        kind: 'implement',
        resource: 'ai',
        persona: 'impl_general',
      });
      const r = await e.c.post('/projects/shop/delete', {
        confirmSlug: 'shop',
        deleteFolder: false,
        deleteRepo: false,
      });
      expect(r.statusCode, r.body).toBe(200);
      expect(r.json().results).toEqual([
        expect.objectContaining({ target: 'registration', ok: true }),
      ]);
      expect(fs.existsSync(p.folderPath)).toBe(true);
      expect(getProject(e.repo, p.id)!.status).toBe('deleted');
      expect((await e.c.call('GET', '/projects/shop')).statusCode).toBe(404);
      expect(
        (await e.c.call('GET', '/projects')).json<{ items: any[] }>().items.map((x) => x.slug),
      ).not.toContain('shop');
      expect(e.s.db.sqlite.prepare('SELECT state FROM jobs WHERE id = ?').get(job.id)).toEqual({
        state: 'canceled',
      });
      expect(e.gh.calls.filter((c) => c[0] === 'repo')).toHaveLength(0);
    }));

  it('폴더 삭제는 재인증이 필요하고, 폴더를 dataRoot/trash로 옮기며 휴지통 기록(30일)을 남긴다', () =>
    withEnv(async (e) => {
      const p = mkProject(e);
      fs.writeFileSync(path.join(p.folderPath, 'keep.txt'), 'data');
      const body = { confirmSlug: 'shop', deleteFolder: true, deleteRepo: false };
      expect((await e.c.post('/projects/shop/delete', body)).json().error.code).toBe(
        'reauth_required',
      );
      expect(fs.existsSync(p.folderPath)).toBe(true);
      await e.reauth();
      const r = await e.c.post('/projects/shop/delete', body);
      expect(r.statusCode, r.body).toBe(200);
      expect(r.json().results.map((x: any) => x.target)).toEqual(['registration', 'folder']);
      expect(fs.existsSync(p.folderPath)).toBe(false);
      const row = e.s.db.sqlite
        .prepare('SELECT trash_path, expires_at, created_at, kind FROM trash_entries')
        .get() as any;
      expect(row.kind).toBe('project_folder');
      expect(row.trash_path.startsWith(path.join(e.dataRoot, 'trash', 'shop-'))).toBe(true);
      expect(fs.readFileSync(path.join(row.trash_path, 'keep.txt'), 'utf8')).toBe('data');
      expect(row.expires_at - row.created_at).toBe(30 * 24 * 3600 * 1000);
    }));

  it('스크립트 락(409 script_locked)·허용 루트 밖(422 folder_delete_denied)이면 아무것도 삭제하지 않는다', () =>
    withEnv(async (e) => {
      const p = mkProject(e);
      await e.reauth();
      e.locks.states.set(path.join(p.folderPath, '.claude-plan-logs/run_plan.lock'), 'busy');
      const body = { confirmSlug: 'shop', deleteFolder: true, deleteRepo: false };
      const locked = await e.c.post('/projects/shop/delete', body);
      expect(locked.statusCode).toBe(409);
      expect(locked.json().error.code).toBe('script_locked');
      e.locks.states.clear();
      const outside = path.join(e.root, 'outside');
      gitInit(outside);
      const q = createProject(e.repo, {
        slug: 'out',
        ticketPrefix: 'OUT',
        name: 'o',
        stack: 'node',
        folderPath: outside,
        status: 'active',
        createdVia: 'import',
      });
      const denied = await e.c.post('/projects/out/delete', {
        confirmSlug: 'out',
        deleteFolder: true,
        deleteRepo: false,
      });
      expect(denied.statusCode, denied.body).toBe(422);
      expect(denied.json().error.code).toBe('folder_delete_denied');
      expect(getProject(e.repo, q.id)!.status).toBe('active');
      expect(getProject(e.repo, p.id)!.status).toBe('active');
      expect(fs.existsSync(outside)).toBe(true);
    }));

  it('미리보기는 대상 경로·저장소·건수와 삭제 가능 여부·사유를 준다', () =>
    withEnv(async (e) => {
      const p = mkProject(e, 'shop', 'SHOP', { githubOwner: 'me', githubRepo: 'shop' });
      fs.writeFileSync(path.join(p.folderPath, 'a.txt'), 'x');
      const r = (await e.c.call('GET', '/projects/shop/deletion-preview')).json<any>();
      expect(r).toMatchObject({
        folderPath: p.folderPath,
        repo: 'me/shop',
        uncommittedCount: 1,
        unpushedCommitCount: 0,
        unmergedBranchCount: 0,
        canDeleteFolder: true,
        folderBlockReason: null,
        canDeleteRepo: true,
      });
      e.gh.scopes = 'Token scopes: repo';
      const r2 = (await e.c.call('GET', '/projects/shop/deletion-preview')).json<any>();
      expect(r2.canDeleteRepo).toBe(false);
      expect(r2.repoBlockReason).toContain('delete_repo');
    }));

  it('GitHub 저장소 삭제 실패는 200의 ok=false와 수동 삭제 URL이고 등록·폴더 삭제 결과는 유지된다(ERR-DEL-6)', () =>
    withEnv(async (e) => {
      const p = mkProject(e, 'shop', 'SHOP', { githubOwner: 'me', githubRepo: 'shop' });
      await e.reauth();
      e.gh.failDelete = true;
      const r = await e.c.post('/projects/shop/delete', {
        confirmSlug: 'shop',
        deleteFolder: true,
        deleteRepo: true,
      });
      expect(r.statusCode, r.body).toBe(200);
      const res = r.json<{ results: any[] }>().results;
      expect(res.map((x) => [x.target, x.ok])).toEqual([
        ['registration', true],
        ['folder', true],
        ['repo', false],
      ]);
      expect(res[2].manualUrl).toContain('github.com/me/shop');
      expect(e.gh.calls).toContainEqual(['repo', 'delete', 'me/shop', '--yes']);
      expect(getProject(e.repo, p.id)!.status).toBe('deleted');
      expect(fs.existsSync(p.folderPath)).toBe(false);
    }));

  it('폴더가 이미 사라진 프로젝트도 서버 등록은 삭제할 수 있다(폴더 소실)', () =>
    withEnv(async (e) => {
      const p = mkProject(e);
      fs.rmSync(p.folderPath, { recursive: true });
      const r = await e.c.post('/projects/shop/delete', {
        confirmSlug: 'shop',
        deleteFolder: false,
        deleteRepo: false,
      });
      expect(r.statusCode, r.body).toBe(200);
      expect(getProject(e.repo, p.id)!.status).toBe('deleted');
    }));

  it('미커밋 변경이 없는 worktree는 git worktree remove로, 있는 것은 휴지통으로 옮긴다', () =>
    withEnv(async (e) => {
      const p = mkProject(e);
      const t1 = createTicket(e.repo, {
        projectId: p.id,
        type: 'issue',
        title: 'a',
        origin: 'admin',
      });
      const t2 = createTicket(e.repo, {
        projectId: p.id,
        type: 'issue',
        title: 'b',
        origin: 'admin',
      });
      const wtRoot = path.join(e.root, 'worktrees');
      const mk = (name: string) => {
        const wt = path.join(wtRoot, name);
        fs.mkdirSync(wtRoot, { recursive: true });
        execFileSync('git', [
          '-C',
          p.folderPath,
          'worktree',
          'add',
          '-q',
          '-b',
          `ticket/${name}`,
          wt,
        ]);
        return wt;
      };
      const clean = mk('clean');
      const dirty = mk('dirty');
      fs.writeFileSync(path.join(dirty, 'wip.txt'), 'wip');
      const ins = e.s.db.sqlite.prepare(
        'INSERT INTO ticket_branches (ticket_id, branch_name, worktree_path, base_commit, head_commit, state, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)',
      );
      ins.run(t1.id, 'ticket/clean', clean, 'a', 'a', 'active', 1, 1);
      ins.run(t2.id, 'ticket/dirty', dirty, 'a', 'a', 'active', 1, 1);
      const r = await e.c.post('/projects/shop/delete', {
        confirmSlug: 'shop',
        deleteFolder: false,
        deleteRepo: false,
      });
      expect(r.statusCode, r.body).toBe(200);
      expect(fs.existsSync(clean)).toBe(false);
      expect(fs.existsSync(dirty)).toBe(false);
      const trash = e.s.db.sqlite
        .prepare('SELECT kind, trash_path FROM trash_entries')
        .all() as any[];
      expect(trash).toHaveLength(1);
      expect(trash[0].kind).toBe('worktree');
      expect(fs.readFileSync(path.join(trash[0].trash_path, 'wip.txt'), 'utf8')).toBe('wip');
    }));
});

// 사용하지 않는 import 방지(설정 직접 주입 도우미)
void setSetting;
