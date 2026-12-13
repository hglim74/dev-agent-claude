import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  SystemGhCli,
  SystemGitCli,
  checkRemoteConnection,
  createGithubRepo,
  forbiddenGhUsage,
  ghAuthStatus,
  parseRemoteUrl,
  remoteUrlHasCredentials,
  type GhCli,
} from '../../src/adapters/git/index.js';
import { getTicketBranch } from '../../src/db/repos/vcs.js';
import {
  PausedWorktrees,
  ProjectGitMutex,
  buildCommitMessage,
  classifyPushFailure,
  commitWorktree,
  createTicketWorktree,
  deleteMergedChildBranch,
  deleteMergedTicketBranch,
  mergeTicketIntoDefault,
  preserveCancelledBranch,
  pushDefaultBranch,
  pushTicketBranch,
  recoverMerge,
  resolveDefaultTip,
  rewindLocalDefault,
  type GitContext,
  type MergeInput,
} from '../../src/engine/git/index.js';
import { makeKit, type Kit } from '../harness/queue-kit.js';
import {
  allowPushes,
  cloneOrigin,
  createBareOrigin,
  git,
  rejectPushes,
} from '../harness/bare-repo.js';
import { getTestRoot } from '../harness/test-root.js';

const ID = ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid'];
let seq = 0;

interface Env {
  kit: Kit;
  ctx: GitContext;
  dir: string;
  bare: string;
  root: string;
  projectId: string;
}

async function setup(opts: { remote?: boolean } = {}): Promise<Env> {
  const root = path.join(getTestRoot().root, `gm-${++seq}`);
  mkdirSync(root, { recursive: true });
  const dir = path.join(root, 'proj');
  let bare = '';
  if (opts.remote === false) {
    mkdirSync(dir);
    git(dir, 'init', '-q', '-b', 'main');
    writeFileSync(path.join(dir, 'README.md'), '# x\n');
    writeFileSync(path.join(dir, 'shared.txt'), 'base\n');
    git(dir, 'add', '-A');
    git(dir, ...ID, 'commit', '-q', '-m', 'init');
  } else {
    bare = createBareOrigin();
    cloneOrigin(bare, dir);
    writeFileSync(path.join(dir, 'shared.txt'), 'base\n');
    writeFileSync(path.join(dir, '.gitignore'), '.env\n');
    git(dir, 'add', '-A');
    git(dir, ...ID, 'commit', '-q', '-m', 'base');
    git(dir, 'push', '-q', 'origin', 'main');
  }
  git(dir, 'config', 'user.name', 't');
  git(dir, 'config', 'user.email', 't@example.invalid');
  const kit = await makeKit();
  const p = kit.project();
  const ctx: GitContext = {
    git: new SystemGitCli(),
    mutex: new ProjectGitMutex(),
    paused: new PausedWorktrees(),
    repo: kit.repo,
  };
  return { kit, ctx, dir, bare, root, projectId: p.id };
}

interface T {
  key: string;
  id: string;
  wt: string;
}

/** 티켓 worktree를 만들고 파일을 쓴 뒤 commit한다. */
async function ticket(e: Env, key: string, files: Record<string, string>): Promise<T> {
  const t = e.kit.ticket(e.projectId);
  const r = await createTicketWorktree(e.ctx, {
    projectId: e.projectId,
    projectDir: e.dir,
    slug: 'proj',
    worktreeRoot: path.join(e.root, 'worktrees'),
    ticketKey: key,
    ticketId: t.id,
    defaultBranch: 'main',
  });
  if (!r.ok) throw new Error(r.message);
  for (const [f, c] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(r.worktreePath, f)), { recursive: true });
    writeFileSync(path.join(r.worktreePath, f), c);
  }
  const c = await commitWorktree(e.ctx, {
    projectId: e.projectId,
    worktreePath: r.worktreePath,
    expectedBranch: `ticket/${key}`,
    message: `feat(app): ${key} work [${key}]\n\nTicket: ${key}\n`,
    ticketId: t.id,
  });
  if (!c.ok) throw new Error(c.message);
  return { key, id: t.id, wt: r.worktreePath };
}

const mergeInput = (e: Env, t: T, over: Partial<MergeInput> = {}): MergeInput => ({
  projectId: e.projectId,
  projectDir: e.dir,
  worktreePath: t.wt,
  ticketKey: t.key,
  ticketId: t.id,
  defaultBranch: 'main',
  remote: e.bare !== '',
  message: buildCommitMessage({
    kind: 'merge_default',
    summary: `${t.key} 머지`,
    ticketKey: t.key,
  }),
  isServerCommit: () => true,
  ...over,
});

const parents = (cwd: string, rev: string): string[] =>
  git(cwd, 'rev-list', '--parents', '-n', '1', rev).trim().split(' ').slice(1);

describe('머지 전 조건과 직접 머지 (09 5.1·5.2절) [FR-GIT-1·2·4~11·13·15~17]', () => {
  let e: Env;
  beforeEach(async () => {
    e = await setup();
  });

  it('--no-ff 머지 commit을 만들어 <기본>을 옮기고 프로젝트 폴더에 반영한다', async () => {
    const t = await ticket(e, 'SHOP-1', { 'a.txt': 'a\n' });
    const before = git(e.dir, 'rev-parse', 'main').trim();
    const r = await mergeTicketIntoDefault(e.ctx, mergeInput(e, t));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(git(e.dir, 'rev-parse', 'main').trim()).toBe(r.mergeSha);
    expect(parents(e.dir, r.mergeSha)).toHaveLength(2);
    expect(parents(e.dir, r.mergeSha)[0]).toBe(before);
    expect(git(e.dir, 'log', '-1', '--format=%B', r.mergeSha)).toContain('Ticket: SHOP-1');
    expect(existsSync(path.join(e.dir, 'a.txt'))).toBe(true);
    // worktree는 티켓 브랜치로 돌아와 있고 깨끗하다
    expect(git(t.wt, 'rev-parse', '--abbrev-ref', 'HEAD').trim()).toBe('ticket/SHOP-1');
    expect(git(t.wt, 'status', '--porcelain').trim()).toBe('');
    expect(getTicketBranch(e.kit.repo, t.id)).toMatchObject({
      state: 'merged',
      mergeCommitSha: r.mergeSha,
    });
  });

  it('<기본>이 다른 브랜치에 checkout되어 있으면 update-ref만 하고 작업 파일은 바꾸지 않는다', async () => {
    git(e.dir, 'switch', '-q', '-c', 'other');
    const t = await ticket(e, 'SHOP-1', { 'a.txt': 'a\n' });
    const r = await mergeTicketIntoDefault(e.ctx, mergeInput(e, t));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(git(e.dir, 'rev-parse', 'main').trim()).toBe(r.mergeSha);
    expect(existsSync(path.join(e.dir, 'a.txt'))).toBe(false);
  });

  it('MC-4: 더러운 worktree는 머지하지 않고 파일 목록을 돌려준다', async () => {
    const t = await ticket(e, 'SHOP-1', { 'a.txt': 'a\n' });
    writeFileSync(path.join(t.wt, 'dirty.txt'), 'x\n');
    const before = git(e.dir, 'rev-parse', 'main').trim();
    const r = await mergeTicketIntoDefault(e.ctx, mergeInput(e, t));
    expect(r).toMatchObject({
      ok: false,
      reason: 'precondition',
      detail: 'MC-4',
      files: ['dirty.txt'],
    });
    expect(git(e.dir, 'rev-parse', 'main').trim()).toBe(before);
  });

  it('MC-5: HEAD가 티켓 브랜치가 아니면 불합격', async () => {
    const t = await ticket(e, 'SHOP-1', { 'a.txt': 'a\n' });
    git(t.wt, 'switch', '-q', '--detach');
    const r = await mergeTicketIntoDefault(e.ctx, mergeInput(e, t));
    expect(r).toMatchObject({ ok: false, reason: 'precondition', detail: 'MC-5' });
  });

  it('MC-6: 원격에 접근할 수 없으면 불합격', async () => {
    const t = await ticket(e, 'SHOP-1', { 'a.txt': 'a\n' });
    git(e.dir, 'remote', 'set-url', 'origin', path.join(e.root, 'missing.git'));
    const r = await mergeTicketIntoDefault(e.ctx, mergeInput(e, t));
    expect(r).toMatchObject({ ok: false, reason: 'precondition', detail: 'MC-6' });
  });

  it('MC-7: 원격 티켓 브랜치에 로컬에 없는 commit이 있으면 fast-forward하고, 갈라지면 불합격', async () => {
    const t = await ticket(e, 'SHOP-1', { 'a.txt': 'a\n' });
    await pushTicketBranch(e.ctx, { remote: true, cwd: t.wt, ticketKey: 'SHOP-1', ticketId: t.id });
    const other = path.join(e.root, 'other');
    cloneOrigin(e.bare, other);
    git(other, 'switch', '-q', 'ticket/SHOP-1');
    writeFileSync(path.join(other, 'ext.txt'), 'e\n');
    git(other, 'add', '-A');
    git(other, ...ID, 'commit', '-q', '-m', 'external');
    git(other, 'push', '-q', 'origin', 'ticket/SHOP-1');
    const ext = git(other, 'rev-parse', 'HEAD').trim();
    const r = await mergeTicketIntoDefault(e.ctx, mergeInput(e, t));
    expect(r.ok).toBe(true);
    expect(existsSync(path.join(e.dir, 'ext.txt'))).toBe(true);
    expect(git(e.dir, 'branch', '--contains', ext, '--list', 'main').trim()).toContain('main');

    // 갈라짐
    const t2 = await ticket(e, 'SHOP-2', { 'b.txt': 'b\n' });
    await pushTicketBranch(e.ctx, { remote: true, cwd: t2.wt, ticketKey: 'SHOP-2' });
    git(other, 'fetch', '-q', 'origin');
    git(other, 'switch', '-q', '-c', 'ticket/SHOP-2', 'origin/ticket/SHOP-2');
    writeFileSync(path.join(other, 'x.txt'), 'x\n');
    git(other, 'add', '-A');
    git(other, ...ID, 'commit', '-q', '-m', 'x');
    git(other, 'push', '-q', 'origin', 'ticket/SHOP-2');
    writeFileSync(path.join(t2.wt, 'y.txt'), 'y\n');
    await commitWorktree(e.ctx, {
      projectId: e.projectId,
      worktreePath: t2.wt,
      message: 'feat(app): y [SHOP-2]\n',
    });
    const r2 = await mergeTicketIntoDefault(e.ctx, mergeInput(e, t2));
    expect(r2).toMatchObject({ ok: false, reason: 'precondition', detail: 'MC-7' });
  });

  it('충돌이면 머지를 되돌리고 충돌 파일을 알린다(<기본>·worktree 불변)', async () => {
    const t1 = await ticket(e, 'SHOP-1', { 'shared.txt': 'one\n' });
    const t2 = await ticket(e, 'SHOP-2', { 'shared.txt': 'two\n' });
    expect((await mergeTicketIntoDefault(e.ctx, mergeInput(e, t1))).ok).toBe(true);
    const main = git(e.dir, 'rev-parse', 'main').trim();
    const r = await mergeTicketIntoDefault(e.ctx, mergeInput(e, t2));
    expect(r).toMatchObject({ ok: false, reason: 'conflict', files: ['shared.txt'] });
    expect(git(e.dir, 'rev-parse', 'main').trim()).toBe(main);
    expect(git(t2.wt, 'rev-parse', '--abbrev-ref', 'HEAD').trim()).toBe('ticket/SHOP-2');
    expect(git(t2.wt, 'status', '--porcelain').trim()).toBe('');
    expect(existsSync(path.join(t2.wt, '.git'))).toBe(true);
  });

  it('머지 결과의 시험 실패는 <기본>을 바꾸지 않고 로그 끝을 돌려준다', async () => {
    const t = await ticket(e, 'SHOP-1', { 'a.txt': 'a\n' });
    const main = git(e.dir, 'rev-parse', 'main').trim();
    let ranAt = '';
    const r = await mergeTicketIntoDefault(
      e.ctx,
      mergeInput(e, t, {
        runChecks: async (wt, sha) => {
          ranAt = git(wt, 'rev-parse', 'HEAD').trim();
          expect(sha).toBe(ranAt);
          return { ok: false, logTail: 'FAIL: 1 test' };
        },
      }),
    );
    expect(r).toMatchObject({ ok: false, reason: 'verify_failed', logTail: 'FAIL: 1 test' });
    expect(git(e.dir, 'rev-parse', 'main').trim()).toBe(main);
    expect(git(t.wt, 'rev-parse', '--abbrev-ref', 'HEAD').trim()).toBe('ticket/SHOP-1');
    expect(ranAt).not.toBe('');
  });

  it('명령 부산물(추적 파일 변경·미추적 파일)은 patch·로그 폴더로 옮기고 M은 그대로다', async () => {
    const t = await ticket(e, 'SHOP-1', { 'a.txt': 'a\n' });
    const artifactDir = path.join(e.root, 'artifacts');
    const r = await mergeTicketIntoDefault(
      e.ctx,
      mergeInput(e, t, {
        artifactDir,
        runChecks: async (wt) => {
          writeFileSync(path.join(wt, 'a.txt'), 'changed by build\n');
          writeFileSync(path.join(wt, 'out.bin'), 'bin\n');
          return { ok: true };
        },
      }),
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(git(e.dir, 'show', `${r.mergeSha}:a.txt`)).toBe('a\n');
    expect(readFileSync(path.join(artifactDir, 'check-artifacts.patch'), 'utf8')).toContain(
      'changed by build',
    );
    expect(existsSync(path.join(artifactDir, 'untracked', 'out.bin'))).toBe(true);
    expect(git(t.wt, 'status', '--porcelain').trim()).toBe('');
  });

  it('<기본>이 계속 바뀌면 3회 뒤 base_moving으로 멈춘다', async () => {
    const t = await ticket(e, 'SHOP-1', { 'a.txt': 'a\n' });
    let n = 0;
    const r = await mergeTicketIntoDefault(
      e.ctx,
      mergeInput(e, t, {
        runChecks: async () => {
          n++;
          git(e.dir, ...ID, 'commit', '-q', '--allow-empty', '-m', `external ${n}`);
          return { ok: true };
        },
      }),
    );
    expect(r).toMatchObject({ ok: false, reason: 'base_moving' });
    expect(n).toBe(3);
    expect(git(t.wt, 'rev-parse', '--abbrev-ref', 'HEAD').trim()).toBe('ticket/SHOP-1');
  });

  it('프로젝트 폴더의 미커밋 변경이 머지와 겹치면 폴더를 바꾸지 않고 실패한다', async () => {
    const t = await ticket(e, 'SHOP-1', { 'shared.txt': 'ticket\n' });
    writeFileSync(path.join(e.dir, 'shared.txt'), 'local edit\n');
    const main = git(e.dir, 'rev-parse', 'main').trim();
    const r = await mergeTicketIntoDefault(e.ctx, mergeInput(e, t));
    expect(r).toMatchObject({ ok: false, reason: 'default_checkout_busy' });
    expect(readFileSync(path.join(e.dir, 'shared.txt'), 'utf8')).toBe('local edit\n');
    expect(git(e.dir, 'rev-parse', 'main').trim()).toBe(main);
  });

  it('겹치지 않는 미커밋 변경은 그대로 두고 머지한다', async () => {
    const t = await ticket(e, 'SHOP-1', { 'a.txt': 'a\n' });
    writeFileSync(path.join(e.dir, 'shared.txt'), 'local edit\n');
    const r = await mergeTicketIntoDefault(e.ctx, mergeInput(e, t));
    expect(r.ok).toBe(true);
    expect(readFileSync(path.join(e.dir, 'shared.txt'), 'utf8')).toBe('local edit\n');
  });

  it('일시정지 worktree는 머지하지 않는다', async () => {
    const t = await ticket(e, 'SHOP-1', { 'a.txt': 'a\n' });
    e.ctx.paused.hold(t.wt);
    expect(await mergeTicketIntoDefault(e.ctx, mergeInput(e, t))).toMatchObject({
      ok: false,
      reason: 'paused',
    });
  });

  it('두 티켓을 동시에 머지해도 둘 다 <기본>에 반영된다(Git 직렬 구간)', async () => {
    const t1 = await ticket(e, 'SHOP-1', { 'a.txt': 'a\n' });
    const t2 = await ticket(e, 'SHOP-2', { 'b.txt': 'b\n' });
    const [r1, r2] = await Promise.all([
      mergeTicketIntoDefault(e.ctx, mergeInput(e, t1)),
      mergeTicketIntoDefault(e.ctx, mergeInput(e, t2)),
    ]);
    expect(r1.ok && r2.ok).toBe(true);
    expect(existsSync(path.join(e.dir, 'a.txt')) && existsSync(path.join(e.dir, 'b.txt'))).toBe(
      true,
    );
  });

  it('원격이 없으면 fetch 없이 머지한다', async () => {
    const e2 = await setup({ remote: false });
    const t = await ticket(e2, 'SHOP-1', { 'a.txt': 'a\n' });
    const r = await mergeTicketIntoDefault(e2.ctx, mergeInput(e2, t));
    expect(r.ok).toBe(true);
    expect(
      await pushDefaultBranch(e2.ctx, {
        cwd: e2.dir,
        defaultBranch: 'main',
        remote: false,
        mergeSha: 'x',
      }),
    ).toEqual({
      ok: true,
      pushed: false,
      skipped: 'no_remote',
    });
  });
});

describe('<기본>의 외부 변경 (09 5.4절) [FR-GIT-1·2·4~11·13·15~17]', () => {
  let e: Env;
  let other: string;
  const tipInput = (over = {}) => ({
    projectDir: '',
    defaultBranch: 'main',
    remote: true,
    isServerCommit: () => false,
    ...over,
  });
  beforeEach(async () => {
    e = await setup();
    other = path.join(e.root, 'other');
    cloneOrigin(e.bare, other);
  });
  const commitIn = (cwd: string, name: string): string => {
    writeFileSync(path.join(cwd, name), `${name}\n`);
    git(cwd, 'add', '-A');
    git(cwd, ...ID, 'commit', '-q', '-m', name);
    return git(cwd, 'rev-parse', 'HEAD').trim();
  };

  it('같으면 그대로, 원격에만 새 commit이면 fast-forward', async () => {
    const same = await resolveDefaultTip(e.ctx, tipInput({ projectDir: e.dir }));
    expect(same).toMatchObject({ ok: true, fastForwarded: false });
    const c = commitIn(other, 'up.txt');
    git(other, 'push', '-q', 'origin', 'main');
    const r = await resolveDefaultTip(e.ctx, tipInput({ projectDir: e.dir }));
    expect(r).toMatchObject({ ok: true, sha: c, fastForwarded: true, incoming: [c] });
    expect(git(e.dir, 'rev-parse', 'main').trim()).toBe(c);
  });

  it('로컬에만 있는 commit: 서버가 만든 것이면 통과, 외부 commit이 있으면 거부', async () => {
    const c = commitIn(e.dir, 'local.txt');
    expect(
      await resolveDefaultTip(e.ctx, tipInput({ projectDir: e.dir, isServerCommit: () => true })),
    ).toMatchObject({
      ok: true,
      sha: c,
    });
    expect(await resolveDefaultTip(e.ctx, tipInput({ projectDir: e.dir }))).toMatchObject({
      ok: false,
      reason: 'external_local_commits',
      commits: [c],
    });
  });

  it('갈라지면 거부하고 아무것도 바꾸지 않는다', async () => {
    commitIn(other, 'r.txt');
    git(other, 'push', '-q', 'origin', 'main');
    const l = commitIn(e.dir, 'l.txt');
    expect(await resolveDefaultTip(e.ctx, tipInput({ projectDir: e.dir }))).toMatchObject({
      ok: false,
      reason: 'diverged',
    });
    expect(git(e.dir, 'rev-parse', 'main').trim()).toBe(l);
  });

  it('마지막 동기화 commit이 원격의 조상이 아니면 이력 재작성으로 본다', async () => {
    const old = git(e.dir, 'rev-parse', 'main').trim();
    git(other, 'reset', '-q', '--soft', 'HEAD~1'); // 원격 이력을 다시 쓴다
    git(other, ...ID, 'commit', '-q', '-m', 'rewritten');
    git(other, 'push', '-q', '--force', 'origin', 'main');
    const r = await resolveDefaultTip(e.ctx, tipInput({ projectDir: e.dir, lastSyncedSha: old }));
    expect(r).toMatchObject({ ok: false, reason: 'history_rewritten' });
  });
});

describe('push와 실패 처리 (09 6절) [FR-GIT-1·2·4~11·13·15~17]', () => {
  let e: Env;
  beforeEach(async () => {
    e = await setup();
  });

  it('티켓 브랜치와 <기본>을 push하고, 이미 올라가 있으면 다시 push하지 않는다', async () => {
    const t = await ticket(e, 'SHOP-1', { 'a.txt': 'a\n' });
    expect(
      await pushTicketBranch(e.ctx, {
        remote: true,
        cwd: t.wt,
        ticketKey: 'SHOP-1',
        ticketId: t.id,
      }),
    ).toMatchObject({
      ok: true,
      pushed: true,
    });
    expect(getTicketBranch(e.kit.repo, t.id)?.pushedAt).not.toBeNull();
    const m = await mergeTicketIntoDefault(e.ctx, mergeInput(e, t));
    if (!m.ok) throw new Error(m.message);
    const p = await pushDefaultBranch(e.ctx, {
      cwd: e.dir,
      defaultBranch: 'main',
      remote: true,
      mergeSha: m.mergeSha,
      ticketId: t.id,
    });
    expect(p).toMatchObject({ ok: true, pushed: true });
    expect(git(e.bare, 'rev-parse', 'main').trim()).toBe(m.mergeSha);
    expect(
      await pushDefaultBranch(e.ctx, {
        cwd: e.dir,
        defaultBranch: 'main',
        remote: true,
        mergeSha: m.mergeSha,
      }),
    ).toMatchObject({ ok: true, pushed: false, skipped: 'already_on_remote' });
  });

  it('릴리즈는 <기본>과 태그를 --atomic으로 함께 push한다', async () => {
    const t = await ticket(e, 'SHOP-1', { 'a.txt': 'a\n' });
    const m = await mergeTicketIntoDefault(e.ctx, mergeInput(e, t));
    if (!m.ok) throw new Error(m.message);
    git(e.dir, ...ID, 'tag', '-a', 'v1.0.0', '-m', 'v1.0.0', m.mergeSha);
    const p = await pushDefaultBranch(e.ctx, {
      cwd: e.dir,
      defaultBranch: 'main',
      remote: true,
      mergeSha: m.mergeSha,
      tag: 'v1.0.0',
    });
    expect(p).toMatchObject({ ok: true, pushed: true });
    expect(git(e.bare, 'rev-parse', 'v1.0.0^{commit}').trim()).toBe(m.mergeSha);
  });

  it('push 거부는 원인을 분류하고, 다시 머지는 조건이 맞을 때만 로컬 <기본>을 되돌린다', async () => {
    const t = await ticket(e, 'SHOP-1', { 'a.txt': 'a\n' });
    const m = await mergeTicketIntoDefault(e.ctx, mergeInput(e, t));
    if (!m.ok) throw new Error(m.message);
    // 그 사이 원격 <기본>이 바뀜 → non-fast-forward
    const other = path.join(e.root, 'other');
    cloneOrigin(e.bare, other);
    writeFileSync(path.join(other, 'up.txt'), 'u\n');
    git(other, 'add', '-A');
    git(other, ...ID, 'commit', '-q', '-m', 'upstream');
    git(other, 'push', '-q', 'origin', 'main');
    const p = await pushDefaultBranch(e.ctx, {
      cwd: e.dir,
      defaultBranch: 'main',
      remote: true,
      mergeSha: m.mergeSha,
    });
    expect(p).toMatchObject({ ok: false, kind: 'non_fast_forward' });
    // M^1은 이제 origin/main의 조상이므로 되돌릴 수 있다
    const rw = await rewindLocalDefault(e.ctx, {
      cwd: e.dir,
      defaultBranch: 'main',
      mergeSha: m.mergeSha,
      remote: true,
      projectId: e.projectId,
    });
    expect(rw).toMatchObject({ ok: true, restoredTo: m.baseSha });
    expect(git(e.dir, 'rev-parse', 'main').trim()).toBe(m.baseSha);
    expect(git(e.dir, 'rev-parse', 'ticket/SHOP-1').trim()).toBe(
      git(t.wt, 'rev-parse', 'HEAD').trim(),
    );
    // 끝이 이번 M이 아니면 되돌리지 않는다
    expect(
      await rewindLocalDefault(e.ctx, {
        cwd: e.dir,
        defaultBranch: 'main',
        mergeSha: m.mergeSha,
        remote: true,
        projectId: e.projectId,
      }),
    ).toMatchObject({ ok: false, reason: 'tip_mismatch' });
  });

  it('서버 쪽 push 거부 hook은 rejected, 해제하면 성공', async () => {
    const t = await ticket(e, 'SHOP-1', { 'a.txt': 'a\n' });
    const m = await mergeTicketIntoDefault(e.ctx, mergeInput(e, t));
    if (!m.ok) throw new Error(m.message);
    rejectPushes(e.bare);
    const p = await pushDefaultBranch(e.ctx, {
      cwd: e.dir,
      defaultBranch: 'main',
      remote: true,
      mergeSha: m.mergeSha,
    });
    expect(p).toMatchObject({ ok: false, kind: 'rejected' });
    allowPushes(e.bare);
    expect(
      await pushDefaultBranch(e.ctx, {
        cwd: e.dir,
        defaultBranch: 'main',
        remote: true,
        mergeSha: m.mergeSha,
      }),
    ).toMatchObject({
      ok: true,
      pushed: true,
    });
  });

  it('원격 접근 불가는 network·auth·timeout으로 분류된다', () => {
    expect(
      classifyPushFailure('fatal: unable to access x: Could not resolve host: github.com'),
    ).toBe('network');
    expect(classifyPushFailure('remote: Permission denied to x.\nfatal: 403')).toBe('auth');
    expect(classifyPushFailure('', true)).toBe('timeout');
    expect(classifyPushFailure('remote: error: GH006: Protected branch update failed')).toBe(
      'protected_branch',
    );
    expect(classifyPushFailure('! [rejected] main -> main (fetch first)')).toBe('non_fast_forward');
  });
});

describe('브랜치 삭제와 보존 (09 7절) [FR-GIT-1·2·4~11·13·15~17]', () => {
  let e: Env;
  beforeEach(async () => {
    e = await setup();
  });

  async function mergedAndPushed(
    key: string,
    files: Record<string, string>,
  ): Promise<{ t: T; sha: string }> {
    const t = await ticket(e, key, files);
    await pushTicketBranch(e.ctx, { remote: true, cwd: t.wt, ticketKey: key });
    const m = await mergeTicketIntoDefault(e.ctx, mergeInput(e, t));
    if (!m.ok) throw new Error(m.message);
    await pushDefaultBranch(e.ctx, {
      cwd: e.dir,
      defaultBranch: 'main',
      remote: true,
      mergeSha: m.mergeSha,
    });
    return { t, sha: m.mergeSha };
  }
  const delInput = (t: T, over = {}) => ({
    projectId: e.projectId,
    projectDir: e.dir,
    worktreePath: t.wt,
    ticketKey: t.key,
    ticketId: t.id,
    defaultBranch: 'main',
    remote: true,
    ticketDone: true,
    ...over,
  });

  it('머지·push가 확인되면 로컬·원격 브랜치와 worktree를 지우고 deleted로 기록한다', async () => {
    const { t } = await mergedAndPushed('SHOP-1', { 'a.txt': 'a\n' });
    const r = await deleteMergedTicketBranch(e.ctx, delInput(t));
    expect(r).toMatchObject({ ok: true, deleted: true, remoteDeleted: true });
    expect(git(e.dir, 'branch', '--list', 'ticket/*').trim()).toBe('');
    expect(git(e.bare, 'branch', '--list', 'ticket/*').trim()).toBe('');
    expect(existsSync(t.wt)).toBe(false);
    expect(getTicketBranch(e.kit.repo, t.id)).toMatchObject({
      state: 'deleted',
      worktreePath: null,
    });
  });

  it('DG-1: done이 아니면 지우지 않는다', async () => {
    const { t } = await mergedAndPushed('SHOP-1', { 'a.txt': 'a\n' });
    expect(await deleteMergedTicketBranch(e.ctx, delInput(t, { ticketDone: false }))).toMatchObject(
      { ok: false, reason: 'not_done' },
    );
    expect(existsSync(t.wt)).toBe(true);
  });

  it('DG-2: 미머지 브랜치는 지우지 않는다', async () => {
    const t = await ticket(e, 'SHOP-1', { 'a.txt': 'a\n' });
    const r = await deleteMergedTicketBranch(e.ctx, delInput(t));
    expect(r).toMatchObject({ ok: false, reason: 'not_in_default' });
    expect(git(e.dir, 'branch', '--list', 'ticket/SHOP-1').trim()).toContain('ticket/SHOP-1');
  });

  it('DG-3: 로컬만 머지하고 push하지 않았으면 지우지 않고 merged로 둔다', async () => {
    const t = await ticket(e, 'SHOP-1', { 'a.txt': 'a\n' });
    const m = await mergeTicketIntoDefault(e.ctx, mergeInput(e, t));
    expect(m.ok).toBe(true);
    const r = await deleteMergedTicketBranch(e.ctx, delInput(t));
    expect(r).toMatchObject({ ok: false, reason: 'not_in_origin_default' });
    expect(getTicketBranch(e.kit.repo, t.id)?.state).toBe('merged');
  });

  it('DG-4: 원격 티켓 브랜치에 <기본>에 없는 commit이 있으면 지우지 않는다', async () => {
    const { t } = await mergedAndPushed('SHOP-1', { 'a.txt': 'a\n' });
    const other = path.join(e.root, 'other');
    cloneOrigin(e.bare, other);
    git(other, 'switch', '-q', 'ticket/SHOP-1');
    writeFileSync(path.join(other, 'later.txt'), 'l\n');
    git(other, 'add', '-A');
    git(other, ...ID, 'commit', '-q', '-m', 'later');
    git(other, 'push', '-q', 'origin', 'ticket/SHOP-1');
    expect(await deleteMergedTicketBranch(e.ctx, delInput(t))).toMatchObject({
      ok: false,
      reason: 'remote_branch_ahead',
    });
    expect(git(e.bare, 'branch', '--list', 'ticket/SHOP-1').trim()).not.toBe('');
  });

  it('DG-5: worktree에 미커밋·미추적 파일이 있으면 지우지 않는다', async () => {
    const { t } = await mergedAndPushed('SHOP-1', { 'a.txt': 'a\n' });
    writeFileSync(path.join(t.wt, 'wip.txt'), 'w\n');
    const r = await deleteMergedTicketBranch(e.ctx, delInput(t));
    expect(r).toMatchObject({ ok: false, reason: 'dirty_worktree', files: ['wip.txt'] });
    expect(existsSync(t.wt)).toBe(true);
  });

  it('.gitignore 대상 파일은 worktree와 함께 지워진다', async () => {
    const { t } = await mergedAndPushed('SHOP-1', { 'a.txt': 'a\n' });
    writeFileSync(path.join(t.wt, '.env'), 'S=1\n');
    expect(await deleteMergedTicketBranch(e.ctx, delInput(t))).toMatchObject({ ok: true });
    expect(existsSync(t.wt)).toBe(false);
  });

  it('하위 브랜치는 상위 브랜치 기준(SG)으로 지운다', async () => {
    const parent = await ticket(e, 'SHOP-1', { 'p.txt': 'p\n' });
    const child = e.kit.ticket(e.projectId);
    const cw = await createTicketWorktree(e.ctx, {
      projectId: e.projectId,
      projectDir: e.dir,
      slug: 'proj',
      worktreeRoot: path.join(e.root, 'worktrees'),
      ticketKey: 'SHOP-2',
      ticketId: child.id,
      defaultBranch: 'main',
      parentKey: 'SHOP-1',
    });
    if (!cw.ok) throw new Error(cw.message);
    writeFileSync(path.join(cw.worktreePath, 'c.txt'), 'c\n');
    await commitWorktree(e.ctx, {
      projectId: e.projectId,
      worktreePath: cw.worktreePath,
      message: 'feat(app): c [SHOP-2]\n',
    });
    const input = {
      projectDir: e.dir,
      worktreePath: cw.worktreePath,
      childKey: 'SHOP-2',
      parentKey: 'SHOP-1',
      childId: child.id,
      childDone: true,
    };
    // 상위에 아직 머지하지 않았으면 지우지 않는다
    expect(await deleteMergedChildBranch(e.ctx, input)).toMatchObject({
      ok: false,
      reason: 'not_in_default',
    });
    git(parent.wt, ...ID, 'merge', '--no-ff', '-q', '-m', 'merge sub', 'ticket/SHOP-2');
    expect(await deleteMergedChildBranch(e.ctx, input)).toMatchObject({
      ok: true,
      deleted: true,
      remoteDeleted: false,
    });
    expect(git(e.dir, 'branch', '--list', 'ticket/SHOP-2').trim()).toBe('');
  });

  it('취소: 깨끗한 worktree는 지우고 브랜치는 preserved로 push하며, 미커밋 변경이 있으면 worktree를 유지한다', async () => {
    const t = await ticket(e, 'SHOP-1', { 'a.txt': 'a\n' });
    const r = await preserveCancelledBranch(e.ctx, {
      projectDir: e.dir,
      worktreePath: t.wt,
      ticketKey: 'SHOP-1',
      ticketId: t.id,
      remote: true,
      push: true,
    });
    expect(r).toMatchObject({ ok: true, worktreeRemoved: true, pushed: true });
    expect(existsSync(t.wt)).toBe(false);
    expect(git(e.dir, 'branch', '--list', 'ticket/SHOP-1').trim()).not.toBe('');
    expect(getTicketBranch(e.kit.repo, t.id)?.state).toBe('preserved');

    const t2 = await ticket(e, 'SHOP-2', { 'b.txt': 'b\n' });
    writeFileSync(path.join(t2.wt, 'wip.txt'), 'w\n');
    const r2 = await preserveCancelledBranch(e.ctx, {
      projectDir: e.dir,
      worktreePath: t2.wt,
      ticketKey: 'SHOP-2',
      ticketId: t2.id,
      remote: true,
      push: false,
    });
    expect(r2).toMatchObject({ worktreeRemoved: false, dirtyFiles: ['wip.txt'], pushed: false });
    expect(existsSync(t2.wt)).toBe(true);
  });
});

describe('중단 복구 (09 12절) [FR-GIT-1·2·4~11·13·15~17]', () => {
  let e: Env;
  beforeEach(async () => {
    e = await setup();
  });
  const rec = (t: T, over = {}) => ({
    projectDir: e.dir,
    worktreePath: t.wt,
    ticketKey: t.key,
    defaultBranch: 'main',
    remote: true,
    ...over,
  });

  it('머지 전이면 restart, 머지 중 중단이면 되돌린 뒤 restart', async () => {
    const t = await ticket(e, 'SHOP-1', { 'a.txt': 'a\n' });
    expect(await recoverMerge(e.ctx, rec(t))).toEqual({ action: 'restart' });
    // 머지 도중 중단: detached HEAD + MERGE_HEAD
    git(t.wt, 'switch', '-q', '--detach', 'main');
    git(t.wt, ...ID, 'merge', '--no-ff', '--no-commit', 'ticket/SHOP-1');
    expect(await recoverMerge(e.ctx, rec(t))).toEqual({ action: 'restart' });
    expect(git(t.wt, 'rev-parse', '--abbrev-ref', 'HEAD').trim()).toBe('ticket/SHOP-1');
    expect(git(t.wt, 'status', '--porcelain').trim()).toBe('');
  });

  it('로컬 <기본>에만 머지가 있으면 push부터, 원격에도 있으면 정리부터, 브랜치가 없으면 deleted 기록', async () => {
    const t = await ticket(e, 'SHOP-1', { 'a.txt': 'a\n' });
    await pushTicketBranch(e.ctx, { remote: true, cwd: t.wt, ticketKey: 'SHOP-1' });
    const m = await mergeTicketIntoDefault(e.ctx, mergeInput(e, t));
    if (!m.ok) throw new Error(m.message);
    expect(await recoverMerge(e.ctx, rec(t))).toEqual({ action: 'push', mergeSha: m.mergeSha });
    await pushDefaultBranch(e.ctx, {
      cwd: e.dir,
      defaultBranch: 'main',
      remote: true,
      mergeSha: m.mergeSha,
    });
    expect(await recoverMerge(e.ctx, rec(t))).toEqual({ action: 'cleanup', mergeSha: m.mergeSha });
    await deleteMergedTicketBranch(e.ctx, {
      projectId: e.projectId,
      projectDir: e.dir,
      worktreePath: t.wt,
      ticketKey: 'SHOP-1',
      defaultBranch: 'main',
      remote: true,
      ticketDone: true,
    });
    expect(await recoverMerge(e.ctx, rec(t))).toEqual({
      action: 'mark_deleted',
      mergeSha: m.mergeSha,
    });
  });

  it('원격 조회가 안 되면 자동 재실행하지 않고 관리자에게 알린다', async () => {
    const t = await ticket(e, 'SHOP-1', { 'a.txt': 'a\n' });
    git(e.dir, 'remote', 'set-url', 'origin', path.join(e.root, 'gone.git'));
    expect((await recoverMerge(e.ctx, rec(t))).action).toBe('notify_admin');
  });

  it('PR 방식에서 PR이 MERGED면 pr_merged', async () => {
    const t = await ticket(e, 'SHOP-1', { 'a.txt': 'a\n' });
    expect(await recoverMerge(e.ctx, rec(t, { prState: 'MERGED' }))).toEqual({
      action: 'pr_merged',
    });
  });
});

describe('gh 어댑터와 GitHub 연동 (09 10절) [FR-GIT-1·2·4~11·13·15~17]', () => {
  it('금지 명령·토큰 URL·원격 URL 해석', () => {
    expect(forbiddenGhUsage(['pr', 'merge', '1', '--admin'])).not.toBeNull();
    expect(forbiddenGhUsage(['pr', 'merge', '1', '--squash'])).not.toBeNull();
    expect(
      forbiddenGhUsage(['pr', 'merge', '1', '--merge', '--match-head-commit', 'abc']),
    ).toBeNull();
    expect(remoteUrlHasCredentials('https://ghp_abc@github.com/o/r.git')).toBe(true);
    expect(remoteUrlHasCredentials('https://github.com/o/r.git')).toBe(false);
    expect(parseRemoteUrl('git@github.com:o/r.git')).toEqual({
      host: 'github.com',
      owner: 'o',
      repo: 'r',
    });
    expect(parseRemoteUrl('https://github.com/o/r')).toEqual({
      host: 'github.com',
      owner: 'o',
      repo: 'r',
    });
    expect(parseRemoteUrl('/tmp/x.git')).toBeNull();
  });

  it('가짜 gh로 인증 확인·저장소 생성', async () => {
    const root = path.join(getTestRoot().root, `gh-${++seq}`);
    mkdirSync(root, { recursive: true });
    const fakeRoot = path.join(root, 'ghroot');
    const gh = new SystemGhCli({ baseEnv: { GH_FAKE_ROOT: fakeRoot } });
    expect(await ghAuthStatus(gh, root)).toMatchObject({ ok: true });
    const out = new SystemGhCli({ baseEnv: { GH_FAKE_ROOT: fakeRoot, GH_FAKE_LOGGED_OUT: '1' } });
    expect(await ghAuthStatus(out, root)).toMatchObject({ ok: false });
    const src = path.join(root, 'src');
    mkdirSync(src);
    git(src, 'init', '-q', '-b', 'main');
    expect(
      await createGithubRepo(gh, { name: 'demo', visibility: 'private', sourceDir: src }),
    ).toEqual({ ok: true });
    expect(git(src, 'remote', 'get-url', 'origin').trim()).toContain('demo.git');
    expect(
      (await createGithubRepo(gh, { name: 'demo', visibility: 'private', sourceDir: src })).ok,
    ).toBe(false);
  });

  it('연결 점검: 토큰 URL 거부, 일반 원격 통과, 공통 이력 없음 거부, github 권한 확인', async () => {
    const e = await setup();
    const gh: GhCli = new SystemGhCli();
    const git2 = e.ctx.git;
    expect(await checkRemoteConnection(git2, gh, e.dir, 'main')).toMatchObject({
      ok: true,
      github: false,
    });
    // 공통 이력이 없는 원격
    const foreign = createBareOrigin({ name: 'foreign', seed: false });
    const fw = path.join(e.root, 'foreign-work');
    cloneOrigin(foreign, fw);
    writeFileSync(path.join(fw, 'only-foreign.txt'), 'f\n');
    git(fw, 'add', '-A');
    git(fw, ...ID, 'commit', '-q', '-m', 'foreign history');
    git(fw, 'push', '-q', 'origin', 'HEAD:main');
    git(e.dir, 'remote', 'set-url', 'origin', foreign);
    expect(await checkRemoteConnection(git2, gh, e.dir, 'main')).toMatchObject({
      ok: false,
      reason: 'unrelated_history',
    });
    git(e.dir, 'remote', 'set-url', 'origin', 'https://ghp_secret@github.com/o/r.git');
    expect(await checkRemoteConnection(git2, gh, e.dir, 'main')).toMatchObject({
      ok: false,
      reason: 'credentials_in_url',
    });
    git(e.dir, 'remote', 'remove', 'origin');
    expect(await checkRemoteConnection(git2, gh, e.dir, 'main')).toMatchObject({
      ok: false,
      reason: 'no_remote',
    });
  });
});
