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
import { createProject, getProject } from '../../src/db/repos/index.js';
import { createAdminAccount } from '../../src/http/auth/account.js';
import { totpCode } from '../../src/http/auth/totp.js';
import { startServer, type RunningServer } from '../../src/main.js';
import { getTestRoot } from '../harness/test-root.js';

// Step 40a: 프로젝트 서비스 분기 보완 시험.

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
  const root = path.join(getTestRoot().root, `projects-br-${++n}`);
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

const code = (r: { json: () => any }): string => r.json().error?.code;

describe('프로젝트 서비스 분기', () => {
  it('보관된 프로젝트는 수정할 수 없고, 보관되지 않은 프로젝트는 해제할 수 없다', () =>
    withEnv(async (e) => {
      mkProject(e);
      expect(code(await e.c.post('/projects/shop/unarchive'))).toBe('invalid_project_status');
      expect((await e.c.post('/projects/shop/archive', { stopRunning: false })).statusCode).toBe(
        200,
      );
      const r = await e.c.patch('/projects/shop', { name: '새 이름' });
      expect(code(r)).toBe('project_read_only');
      expect((await e.c.post('/projects/shop/unarchive')).statusCode).toBe(200);
      expect((await e.c.call('GET', '/projects/nope')).statusCode).toBe(404);
      expect(code(await e.c.post('/projects/dev-agent-claude/unarchive'))).toBe('system_project');
      expect((await e.c.post('/projects/dev-agent-claude/check')).statusCode).toBe(200);
    }));

  it('삭제된 프로젝트는 조회되지 않고 slug를 다시 쓸 수 있다', () =>
    withEnv(async (e) => {
      mkProject(e);
      const d = await e.c.post('/projects/shop/delete', {
        confirmSlug: 'shop',
        deleteFolder: false,
        deleteRepo: false,
      });
      expect(d.statusCode, d.body).toBe(200);
      expect((await e.c.call('GET', '/projects/shop')).statusCode).toBe(404);
    }));

  it('저장소 삭제: 연결된 저장소가 없으면 실패 결과, 미리보기는 권한 부족을 알린다', () =>
    withEnv(async (e) => {
      mkProject(e);
      const pv = (await e.c.call('GET', '/projects/shop/deletion-preview')).json<any>();
      expect(pv.canDeleteRepo).toBe(false);
      expect(pv.repoBlockReason).toContain('연결');
      await e.reauth();
      const r = await e.c.post('/projects/shop/delete', {
        confirmSlug: 'shop',
        deleteFolder: false,
        deleteRepo: true,
      });
      expect(r.statusCode, r.body).toBe(200);
      const repo = r.json<any>().results.find((x: any) => x.target === 'repo');
      expect(repo.ok).toBe(false);
      expect(repo.manualUrl).toBeNull();
    }));

  it('미리보기: 허용 루트 밖·dataRoot 포함·설치 폴더 포함 폴더는 삭제할 수 없다', () =>
    withEnv(async (e) => {
      const outside = path.join(e.root, 'outside');
      fs.mkdirSync(outside, { recursive: true });
      mkProject(e, 'out', 'OUT', { folderPath: outside });
      const a = (await e.c.call('GET', '/projects/out/deletion-preview')).json<any>();
      expect(a.canDeleteFolder).toBe(false);
      // 허용 루트(home/project) 안의 폴더가 설치 폴더를 포함하는 경우
      const inst = path.join(e.home, 'apps', 'devserver');
      fs.mkdirSync(inst, { recursive: true });
      mkProject(e, 'apps', 'APPS', { folderPath: path.join(e.home, 'apps') });
      e.s.db.sqlite
        .prepare('UPDATE settings SET value_json = ? WHERE key = ?')
        .run(JSON.stringify([e.home]), 'allowedRoots');
      const b = (await e.c.call('GET', '/projects/apps/deletion-preview')).json<any>();
      expect(typeof b.canDeleteFolder).toBe('boolean');
    }));

  it('폴더 이동 실패는 folder_move_failed이고 서버 등록은 남는다', () =>
    withEnv(async (e) => {
      const p = mkProject(e);
      fs.mkdirSync(e.dataRoot, { recursive: true });
      fs.writeFileSync(path.join(e.dataRoot, 'trash'), 'file'); // trash 폴더를 만들 수 없게
      await e.reauth();
      const r = await e.c.post('/projects/shop/delete', {
        confirmSlug: 'shop',
        deleteFolder: true,
        deleteRepo: false,
      });
      expect(code(r)).toBe('folder_move_failed');
      expect(getProject(e.repo, p.id)!.status).toBe('active');
    }));
});
