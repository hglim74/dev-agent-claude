import { appendFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { SystemGitCli } from '../../src/adapters/git/index.js';
import {
  ProjectGitMutex,
  PausedWorktrees,
  createTicketWorktree,
  ensureWorktree,
  type GitContext,
} from '../../src/engine/git/index.js';
import {
  copyWorktreeFiles,
  ensureDecisionsUnionAttribute,
  resolveDefaultBasePoint,
} from '../../src/engine/git/worktree.js';
import { makeKit } from '../harness/queue-kit.js';
import { cloneOrigin, createBareOrigin, git } from '../harness/bare-repo.js';
import { getTestRoot } from '../harness/test-root.js';

const ID = ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid'];
let seq = 0;

async function setup(opts: { remote?: boolean; withRepo?: boolean } = {}) {
  const root = path.join(getTestRoot().root, `gwb-${++seq}`);
  mkdirSync(root, { recursive: true });
  const dir = path.join(root, 'proj');
  if (opts.remote === false) {
    mkdirSync(dir);
    git(dir, 'init', '-q', '-b', 'main');
    writeFileSync(path.join(dir, 'README.md'), '# x\n');
    writeFileSync(path.join(dir, '.gitignore'), '.env\nlocal.cfg\ncache/\n');
    git(dir, 'add', '-A');
    git(dir, ...ID, 'commit', '-q', '-m', 'init');
  } else {
    const bare = createBareOrigin();
    cloneOrigin(bare, dir);
    writeFileSync(path.join(dir, '.gitignore'), '.env\nlocal.cfg\ncache/\n');
    git(dir, 'add', '-A');
    git(dir, ...ID, 'commit', '-q', '-m', 'ignore');
    git(dir, 'push', '-q', 'origin', 'main');
  }
  const kit = await makeKit();
  const p = kit.project();
  const t = kit.ticket(p.id);
  const ctx: GitContext = {
    git: new SystemGitCli(),
    mutex: new ProjectGitMutex(),
    paused: new PausedWorktrees(),
    ...(opts.withRepo === false ? {} : { repo: kit.repo }),
  };
  const input = (over: Record<string, unknown> = {}) => ({
    projectId: p.id,
    projectDir: dir,
    slug: 'proj',
    worktreeRoot: path.join(root, 'worktrees'),
    ticketKey: 'SHOP-1',
    ...(opts.withRepo === false ? {} : { ticketId: t.id }),
    defaultBranch: 'main',
    ...over,
  });
  return { ctx, dir, root, input, git: ctx.git };
}

describe('worktree 분기 보완', () => {
  it('info/attributes: 개행 없는 기존 내용에 줄을 덧붙인다', async () => {
    const e = await setup({ remote: false });
    const f = path.join(e.dir, '.git', 'info', 'attributes');
    mkdirSync(path.dirname(f), { recursive: true });
    writeFileSync(f, '*.bin binary');
    expect(await ensureDecisionsUnionAttribute(e.git, e.dir)).toBe(true);
    expect(await ensureDecisionsUnionAttribute(e.git, e.dir)).toBe(false);
    const f2 = path.join(e.dir, '.git', 'info', 'attributes');
    rmSync(f2);
    writeFileSync(f2, '');
    expect(await ensureDecisionsUnionAttribute(e.git, e.dir)).toBe(true);
  });

  it('기본 브랜치 분기점: 없음·원격만·push 실패 끝', async () => {
    const e = await setup();
    expect(await resolveDefaultBasePoint(e.git, e.dir, 'nope', true)).toEqual({ missing: true });
    expect(await resolveDefaultBasePoint(e.git, e.dir, 'nope', false)).toEqual({ missing: true });
    const tip = git(e.dir, 'rev-parse', 'main').trim();
    git(e.dir, 'checkout', '-q', '-b', 'tmp');
    git(e.dir, 'branch', '-q', '-D', 'main');
    const r = await resolveDefaultBasePoint(e.git, e.dir, 'main', true);
    expect(r).toEqual({ ref: tip, warnings: [] });
    git(e.dir, 'branch', 'main', tip);
    git(e.dir, 'checkout', '-q', 'main');
    writeFileSync(path.join(e.dir, 'a.txt'), 'a');
    git(e.dir, 'add', '-A');
    git(e.dir, ...ID, 'commit', '-q', '-m', 'ahead');
    const ahead = git(e.dir, 'rev-parse', 'main').trim();
    expect(await resolveDefaultBasePoint(e.git, e.dir, 'main', true)).toEqual({
      ref: ahead,
      warnings: [],
    });
    expect(await resolveDefaultBasePoint(e.git, e.dir, 'main', true, () => true)).toEqual({
      ref: tip,
      warnings: [],
    });
  });

  it('생성: 기본 브랜치 없음·경로 점유·설정 실패(메시지 없음)·복사 거부', async () => {
    const e = await setup({ withRepo: false });
    const miss = await createTicketWorktree(e.ctx, e.input({ defaultBranch: 'nope' }));
    expect(miss).toMatchObject({ ok: false, reason: 'git_error' });
    const wt = path.join(e.root, 'worktrees', 'proj', 'SHOP-1');
    mkdirSync(wt, { recursive: true });
    expect(await createTicketWorktree(e.ctx, e.input())).toMatchObject({
      ok: false,
      reason: 'path_occupied',
    });
    rmSync(wt, { recursive: true });
    const bad = await createTicketWorktree(
      e.ctx,
      e.input({ runSetup: () => Promise.resolve({ ok: false }) }),
    );
    expect(bad).toMatchObject({ ok: false, reason: 'setup_failed' });
    const rej = await createTicketWorktree(e.ctx, e.input({ copyFiles: ['README.md'] }));
    expect(rej).toMatchObject({ ok: false, reason: 'copy_rejected' });
    writeFileSync(path.join(e.dir, 'local.cfg'), 'x');
    mkdirSync(path.join(e.dir, 'cache', 'd'), { recursive: true });
    writeFileSync(path.join(e.dir, 'cache', 'd', 'f'), 'x');
    const okRes = await createTicketWorktree(
      e.ctx,
      e.input({
        copyFiles: ['local.cfg', 'cache/', 'missing.cfg'],
        runSetup: () => Promise.resolve({ ok: true }),
      }),
    );
    expect(okRes.ok).toBe(true);
    expect(existsSync(path.join(wt, 'cache', 'd', 'f'))).toBe(true);
  });

  it('생성: 원격 브랜치 이름 충돌·롤백 시 remove 실패 처리', async () => {
    const e = await setup({ withRepo: false });
    writeFileSync(path.join(e.dir, 'local.cfg'), 'x');
    const r = await createTicketWorktree(
      e.ctx,
      e.input({
        copyFiles: ['local.cfg'],
        runSetup: (wt: string) => {
          appendFileSync(path.join(wt, 'untracked-new.txt'), 'u');
          return Promise.resolve({ ok: false, message: 'boom' });
        },
      }),
    );
    expect(r).toMatchObject({ ok: false, reason: 'setup_failed', message: 'boom' });
    expect(existsSync(path.join(e.root, 'worktrees', 'proj', 'SHOP-1'))).toBe(false);
  });

  it('재생성(ensure): 브랜치 없음·경로 점유·복사 거부·설정 실패·정상', async () => {
    const e = await setup({ withRepo: false });
    expect(await ensureWorktree(e.ctx, e.input())).toMatchObject({
      ok: false,
      reason: 'git_error',
    });
    git(e.dir, 'branch', 'ticket/SHOP-1');
    const wt = path.join(e.root, 'worktrees', 'proj', 'SHOP-1');
    mkdirSync(wt, { recursive: true });
    expect(await ensureWorktree(e.ctx, e.input())).toMatchObject({ reason: 'path_occupied' });
    rmSync(wt, { recursive: true });
    expect(await ensureWorktree(e.ctx, e.input({ copyFiles: ['README.md'] }))).toMatchObject({
      reason: 'copy_rejected',
    });
    git(e.dir, 'worktree', 'prune');
    rmSync(wt, { recursive: true, force: true });
    const bad = await ensureWorktree(
      e.ctx,
      e.input({ runSetup: () => Promise.resolve({ ok: false }) }),
    );
    expect(bad).toMatchObject({ ok: false, reason: 'setup_failed' });
    git(e.dir, 'worktree', 'remove', wt);
    const good = await ensureWorktree(
      e.ctx,
      e.input({ runSetup: () => Promise.resolve({ ok: true }) }),
    );
    expect(good).toMatchObject({ ok: true, recreated: true });
    const again = await ensureWorktree(e.ctx, e.input());
    expect(again).toMatchObject({ ok: true, recreated: false });
  });

  it('copyWorktreeFiles: 잘못된 경로', async () => {
    const e = await setup({ remote: false });
    for (const bad of ['../x', '/abs', '.', '..']) {
      expect(await copyWorktreeFiles(e.git, e.dir, e.dir, [bad])).toMatchObject({ ok: false });
    }
  });

  it('git이 아닌 오류는 그대로 던진다', async () => {
    const e = await setup({ withRepo: false });
    const boom: GitContext = {
      ...e.ctx,
      git: {
        run: () => Promise.reject(new TypeError('x')),
      } as unknown as GitContext['git'],
    };
    await expect(createTicketWorktree(boom, e.input())).rejects.toThrow('x');
  });
});
