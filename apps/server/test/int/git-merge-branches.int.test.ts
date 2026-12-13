import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { GitError, SystemGitCli, type GitCli } from '../../src/adapters/git/index.js';
import {
  PausedWorktrees,
  ProjectGitMutex,
  buildCommitMessage,
  checkMergePreconditions,
  commitWorktree,
  createTicketWorktree,
  mergeTicketIntoDefault,
  pushTicketBranch,
  resolveDefaultTip,
  type GitContext,
  type MergeInput,
} from '../../src/engine/git/index.js';
import { makeKit } from '../harness/queue-kit.js';
import { cloneOrigin, createBareOrigin, git } from '../harness/bare-repo.js';
import { getTestRoot } from '../harness/test-root.js';

const ID = ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid'];
let seq = 0;

async function setup(opts: { remote?: boolean; repo?: boolean } = {}) {
  const root = path.join(getTestRoot().root, `gmb-${++seq}`);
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
    git(dir, 'add', '-A');
    git(dir, ...ID, 'commit', '-q', '-m', 'base');
    git(dir, 'push', '-q', 'origin', 'main');
  }
  git(dir, 'config', 'user.name', 't');
  git(dir, 'config', 'user.email', 't@example.invalid');
  const kit = await makeKit();
  const p = kit.project();
  const sys = new SystemGitCli();
  const ctx: GitContext = {
    git: sys,
    mutex: new ProjectGitMutex(),
    paused: new PausedWorktrees(),
    ...(opts.repo === false ? {} : { repo: kit.repo }),
  };
  const env = { kit, ctx, dir, bare, root, projectId: p.id, sys };
  const ticket = async (key: string, files: Record<string, string>) => {
    const t = kit.ticket(p.id);
    const r = await createTicketWorktree(ctx, {
      projectId: p.id,
      projectDir: dir,
      slug: 'proj',
      worktreeRoot: path.join(root, 'worktrees'),
      ticketKey: key,
      ...(opts.repo === false ? {} : { ticketId: t.id }),
      defaultBranch: 'main',
    });
    if (!r.ok) throw new Error(r.message);
    for (const [f, c] of Object.entries(files)) {
      writeFileSync(path.join(r.worktreePath, f), c);
    }
    const c = await commitWorktree(ctx, {
      projectId: p.id,
      worktreePath: r.worktreePath,
      expectedBranch: `ticket/${key}`,
      message: `feat(app): ${key} work [${key}]\n\nTicket: ${key}\n`,
    });
    if (!c.ok) throw new Error(c.message);
    return { key, id: t.id, wt: r.worktreePath };
  };
  const input = (t: { key: string; id: string; wt: string }, over: Partial<MergeInput> = {}) =>
    ({
      projectId: p.id,
      projectDir: dir,
      worktreePath: t.wt,
      ticketKey: t.key,
      ...(opts.repo === false ? {} : { ticketId: t.id }),
      defaultBranch: 'main',
      remote: bare !== '',
      message: buildCommitMessage({
        kind: 'merge_default',
        summary: `${t.key} 머지`,
        ticketKey: t.key,
      }),
      isServerCommit: () => true,
      ...over,
    }) as MergeInput;
  const wrap = (fn: (args: readonly string[]) => 'fail' | 'throw' | null): GitContext => {
    const g = {
      run: (cwd: string, args: string[], o?: { allowFailure?: boolean }) => {
        const m = fn(args);
        if (m === 'throw')
          return Promise.reject(
            new GitError('boom', args as string[], {
              code: 1,
              stdout: '',
              stderr: '',
              timedOut: false,
            }),
          );
        if (m === 'fail')
          return Promise.resolve({ code: 1, stdout: '', stderr: 'x', timedOut: false });
        return sys.run(cwd, args, o);
      },
    } as unknown as GitCli;
    return { ...ctx, git: g };
  };
  const commitIn = (cwd: string, name: string): string => {
    writeFileSync(path.join(cwd, name), `${name}\n`);
    git(cwd, 'add', '-A');
    git(cwd, ...ID, 'commit', '-q', '-m', name);
    return git(cwd, 'rev-parse', 'HEAD').trim();
  };
  return { ...env, ticket, input, wrap, commitIn };
}

describe('머지 전 조건 분기', () => {
  it('진행 중 작업·릴리즈 태그 포함 여부', async () => {
    const e = await setup({ remote: false });
    const t = await e.ticket('SHOP-1', { 'a.txt': 'a\n' });
    const gd = git(t.wt, 'rev-parse', '--git-dir').trim();
    writeFileSync(path.join(t.wt, gd.startsWith('/') ? '' : '', '.git-marker'), '');
    const pre = (over = {}) =>
      checkMergePreconditions(e.ctx, {
        worktreePath: t.wt,
        ticketKey: t.key,
        remote: false,
        ...over,
      });
    const tag = git(e.dir, 'rev-parse', 'main').trim();
    expect(await pre({ releaseTagCommit: tag })).toMatchObject({ ok: false, code: 'MC-4' });
    const head = git(t.wt, 'rev-parse', 'HEAD').trim();
    git(e.dir, 'checkout', '-q', '-b', 'side');
    const side = e.commitIn(e.dir, 'side.txt');
    expect(await pre({ releaseTagCommit: side })).toMatchObject({
      ok: false,
      code: 'MC-5',
      message: expect.stringContaining('태그') as string,
    });
    expect(head).toBeTruthy();
    writeFileSync(path.join(path.resolve(t.wt, gd), 'MERGE_HEAD'), head);
    expect(await pre()).toMatchObject({ ok: false, code: 'MC-5' });
  });

  it('MC-7: 원격이 뒤처진 경우는 통과, ff 실패는 불합격', async () => {
    const e = await setup();
    const t = await e.ticket('SHOP-1', { 'a.txt': 'a\n' });
    await pushTicketBranch(e.ctx, { remote: true, cwd: t.wt, ticketKey: 'SHOP-1', ticketId: t.id });
    writeFileSync(path.join(t.wt, 'b.txt'), 'b\n');
    await commitWorktree(e.ctx, {
      projectId: e.projectId,
      worktreePath: t.wt,
      message: 'feat(app): b [SHOP-1]\n',
    });
    const ok = await checkMergePreconditions(e.ctx, {
      worktreePath: t.wt,
      ticketKey: t.key,
      remote: true,
    });
    expect(ok).toMatchObject({ ok: true, externalCommits: [] });
    // 원격이 앞섬 + ff 실패(가짜)
    const other = path.join(e.root, 'other');
    cloneOrigin(e.bare, other);
    git(other, 'switch', '-q', 'ticket/SHOP-1');
    git(other, 'reset', '-q', '--hard', 'origin/ticket/SHOP-1');
    e.commitIn(other, 'ext.txt');
    git(other, 'push', '-q', 'origin', 'ticket/SHOP-1');
    // 로컬이 원격보다 앞서는 상태로 만들려면 원격이 로컬의 조상이어야 하므로 로컬에 b.txt 없는 쪽으로
    const lag = e.wrap((a) => (a[0] === 'merge' && a[1] === '--ff-only' ? 'fail' : null));
    git(t.wt, 'reset', '-q', '--hard', 'origin/ticket/SHOP-1~1');
    const r = await checkMergePreconditions(lag, {
      worktreePath: t.wt,
      ticketKey: t.key,
      remote: true,
    });
    expect(r).toMatchObject({ ok: false, code: 'MC-7' });
  });
});

describe('기본 브랜치 판정 분기', () => {
  it('fetch 실패·로컬 없음·원격만·이력 재작성·ff 실패', async () => {
    const e = await setup();
    const tip = (over = {}) =>
      resolveDefaultTip(e.ctx, {
        projectDir: e.dir,
        defaultBranch: 'main',
        remote: true,
        isServerCommit: () => false,
        ...over,
      });
    const other = path.join(e.root, 'other');
    cloneOrigin(e.bare, other);
    const ahead = e.commitIn(other, 'o.txt');
    git(other, 'push', '-q', 'origin', 'main');
    git(e.dir, 'fetch', '-q', 'origin');
    // ff 실패: 프로젝트 폴더의 미커밋 변경이 겹침
    writeFileSync(path.join(e.dir, 'o.txt'), 'dirty\n');
    git(e.dir, 'add', 'o.txt');
    expect(await tip({ skipFetch: true })).toMatchObject({ ok: false, reason: 'ff_failed' });
    git(e.dir, 'reset', '-q');
    writeFileSync(path.join(e.dir, 'o.txt'), '');
    await import('node:fs').then((fs) => fs.rmSync(path.join(e.dir, 'o.txt')));
    // 이력 재작성
    const unrelated = git(e.dir, 'rev-parse', 'main').trim();
    git(e.dir, 'checkout', '-q', '-b', 'side');
    const other2 = e.commitIn(e.dir, 'z.txt');
    expect(await tip({ skipFetch: true, lastSyncedSha: other2 })).toMatchObject({
      ok: false,
      reason: 'history_rewritten',
    });
    // 로컬 main 삭제 → 원격 sha만
    git(e.dir, 'branch', '-q', '-D', 'main');
    expect(await tip({ skipFetch: true })).toMatchObject({
      ok: true,
      sha: ahead,
      fastForwarded: false,
    });
    expect(await tip({ skipFetch: true, remote: false })).toMatchObject({
      ok: false,
      reason: 'missing_branch',
    });
    expect(unrelated).toBeTruthy();
    // fetch 실패
    git(e.dir, 'remote', 'set-url', 'origin', path.join(e.root, 'missing.git'));
    expect(await tip()).toMatchObject({ ok: false, reason: 'fetch_failed' });
  });
});

describe('직접 머지 분기', () => {
  it('저장소 기록 없이 머지·변경 없음·부산물은 버린다', async () => {
    const e = await setup({ remote: false, repo: false });
    const t = await e.ticket('SHOP-1', { 'a.txt': 'a\n' });
    const r = await mergeTicketIntoDefault(
      e.ctx,
      e.input(t, {
        runChecks: (wt) => {
          writeFileSync(path.join(wt, 'a.txt'), 'changed\n');
          writeFileSync(path.join(wt, 'junk.txt'), 'j\n');
          return Promise.resolve({ ok: true });
        },
      }),
    );
    expect(r).toMatchObject({ ok: true, noChanges: false });
    const t2 = await e.ticket('SHOP-2', {});
    const again = await mergeTicketIntoDefault(e.ctx, e.input(t2));
    expect(again).toMatchObject({ ok: true });
    const t3 = await e.ticket('SHOP-3', { 'c.txt': 'c\n' });
    const same = await mergeTicketIntoDefault(e.ctx, e.input(t3));
    expect(same.ok).toBe(true);
    const noop = await mergeTicketIntoDefault(e.ctx, e.input(t3));
    expect(noop).toMatchObject({ ok: true });
  });

  it('기본 브랜치 없음(default_tip)·진행 중 merge가 있는 폴더', async () => {
    const e = await setup({ remote: false });
    const t = await e.ticket('SHOP-1', { 'a.txt': 'a\n' });
    expect(
      await mergeTicketIntoDefault(e.ctx, e.input(t, { defaultBranch: 'nope' })),
    ).toMatchObject({
      ok: false,
      reason: 'default_tip',
    });
    const head = git(e.dir, 'rev-parse', 'HEAD').trim();
    writeFileSync(path.join(e.dir, '.git', 'MERGE_HEAD'), head);
    expect(await mergeTicketIntoDefault(e.ctx, e.input(t))).toMatchObject({
      ok: false,
      reason: 'default_checkout_busy',
    });
  });

  it('프로젝트 폴더가 다른 브랜치면 update-ref: 원격만 있는 기본 브랜치, 실패하면 재시도 후 base_moving', async () => {
    const e = await setup();
    const t = await e.ticket('SHOP-1', { 'a.txt': 'a\n' });
    git(e.dir, 'checkout', '-q', '-b', 'other');
    git(e.dir, 'branch', '-q', '-D', 'main');
    const bad = e.wrap((a) => (a[0] === 'update-ref' && !a.includes('-d') ? 'fail' : null));
    expect(await mergeTicketIntoDefault(bad, e.input(t))).toMatchObject({
      ok: false,
      reason: 'base_moving',
    });
    const r = await mergeTicketIntoDefault(e.ctx, e.input(t));
    expect(r.ok).toBe(true);
  });

  it('git 오류는 git_error, 그 밖은 던진다', async () => {
    const e = await setup({ remote: false });
    const t = await e.ticket('SHOP-1', { 'a.txt': 'a\n' });
    const bad = e.wrap((a) => (a[0] === 'switch' && a.includes('--detach') ? 'throw' : null));
    expect(await mergeTicketIntoDefault(bad, e.input(t))).toMatchObject({
      ok: false,
      reason: 'git_error',
    });
    const weird = {
      ...e.ctx,
      git: {
        run: (cwd: string, args: string[], o?: { allowFailure?: boolean }) =>
          args[0] === 'switch' && args.includes('--detach')
            ? Promise.reject(new TypeError('weird'))
            : e.sys.run(cwd, args, o),
      } as unknown as GitCli,
    };
    await expect(mergeTicketIntoDefault(weird, e.input(t))).rejects.toThrow('weird');
  });

  it('머지 실패(충돌 아님)는 git_error', async () => {
    const e = await setup({ remote: false });
    const t = await e.ticket('SHOP-1', { 'a.txt': 'a\n' });
    const bad = e.wrap((a) => (a[0] === 'merge' && a[1] === '--no-ff' ? 'fail' : null));
    expect(await mergeTicketIntoDefault(bad, e.input(t))).toMatchObject({
      ok: false,
      reason: 'git_error',
    });
  });
});
