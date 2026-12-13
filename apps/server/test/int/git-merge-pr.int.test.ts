import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { SystemGhCli, SystemGitCli } from '../../src/adapters/git/index.js';
import { getTicketBranch } from '../../src/db/repos/vcs.js';
import {
  PausedWorktrees,
  ProjectGitMutex,
  buildCommitMessage,
  commitWorktree,
  createTicketWorktree,
  mergeTicketIntoDefault,
  mergeTicketViaPr,
  prepareRevert,
  PR_PENDING_LIMIT_MS,
  type GitContext,
  type PrMergeInput,
} from '../../src/engine/git/index.js';
import { makeKit, type Kit } from '../harness/queue-kit.js';
import { cloneOrigin, createBareOrigin, git } from '../harness/bare-repo.js';
import { getTestRoot } from '../harness/test-root.js';

// TS-GIT(PR 방식, 09 11절), ERR-MRG-4, 되돌리기(09 8절) [FR-GIT-12·14]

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

const prInput = (
  e: Env,
  t: T,
  gh: SystemGhCli,
  over: Partial<PrMergeInput> = {},
): PrMergeInput => ({
  projectId: e.projectId,
  projectDir: e.dir,
  worktreePath: t.wt,
  ticketKey: t.key,
  ticketId: t.id,
  defaultBranch: 'main',
  gh,
  title: `merge: ${t.key} 머지 [${t.key}]`,
  body: `티켓: ${t.key}`,
  mergeBody: `Ticket: ${t.key}\n`,
  ...over,
});

const ghFor = (e: Env, env: Record<string, string> = {}): SystemGhCli =>
  new SystemGhCli({ baseEnv: { GH_FAKE_ROOT: path.join(e.root, 'ghroot'), ...env } });

const calls = (e: Env): { args: string[] }[] => {
  const f = path.join(e.root, 'ghroot', 'calls.jsonl');
  return existsSync(f)
    ? readFileSync(f, 'utf8')
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l) as { args: string[] })
    : [];
};

describe('PR 방식 머지 (09 11절) [FR-GIT-14]', () => {
  let e: Env;
  beforeEach(async () => {
    e = await setup();
  });

  it('PR 생성 → 머지 → MERGED: 원격·로컬 <기본> 반영, PR 번호·머지 commit 기록, 금지 옵션 없음', async () => {
    const t = await ticket(e, 'T-1', { 'a.txt': 'a\n' });
    const r = await mergeTicketViaPr(e.ctx, prInput(e, t, ghFor(e)));
    expect(r).toMatchObject({ status: 'merged', prNumber: 1 });
    expect(git(e.bare, 'show', 'main:a.txt')).toBe('a\n');
    expect(git(e.dir, 'rev-parse', 'main').trim()).toBe(git(e.bare, 'rev-parse', 'main').trim());
    const b = getTicketBranch(e.kit.repo, t.id);
    expect(b).toMatchObject({ state: 'merged', prNumber: 1 });
    expect(b?.mergeCommitSha).toBe(git(e.bare, 'rev-parse', 'main').trim());
    const all = calls(e).map((c) => c.args.join(' '));
    expect(all.some((a) => a.startsWith('pr create --base main --head ticket/T-1'))).toBe(true);
    const merge = all.find((a) => a.startsWith('pr merge'));
    expect(merge).toContain('--merge --match-head-commit');
    for (const f of ['--squash', '--rebase', '--admin', '--delete-branch'])
      expect(merge).not.toContain(f);
  });

  it('검사 대기는 60초 뒤 재확인(pending), 24시간이 지나면 실패 (ERR-MRG-4)', async () => {
    const t = await ticket(e, 'T-2', { 'b.txt': 'b\n' });
    const gh = ghFor(e, { GH_FAKE_PR_BLOCK: 'pending' });
    const r = await mergeTicketViaPr(e.ctx, prInput(e, t, gh));
    expect(r).toMatchObject({ status: 'pending', retryAfterSeconds: 60, prNumber: 1 });
    // 재시도는 같은 PR을 쓰고 새로 만들지 않는다.
    const again = await mergeTicketViaPr(
      e.ctx,
      prInput(e, t, gh, { prNumber: 1, waitedMs: 60_000 }),
    );
    expect(again.status).toBe('pending');
    expect(calls(e).filter((c) => c.args[1] === 'create')).toHaveLength(1);
    const late = await mergeTicketViaPr(
      e.ctx,
      prInput(e, t, gh, { prNumber: 1, waitedMs: PR_PENDING_LIMIT_MS }),
    );
    expect(late).toMatchObject({ status: 'failed', reason: 'checks_timeout' });
    // 대기가 풀리면 머지된다.
    const ok = await mergeTicketViaPr(e.ctx, prInput(e, t, ghFor(e), { prNumber: 1 }));
    expect(ok.status).toBe('merged');
  });

  it('리뷰 필요·검사 실패는 즉시 실패(PR 링크 포함)', async () => {
    const t = await ticket(e, 'T-3', { 'c.txt': 'c\n' });
    const rv = await mergeTicketViaPr(
      e.ctx,
      prInput(e, t, ghFor(e, { GH_FAKE_PR_BLOCK: 'review' })),
    );
    expect(rv).toMatchObject({ status: 'failed', reason: 'review_required' });
    const ck = await mergeTicketViaPr(
      e.ctx,
      prInput(e, t, ghFor(e, { GH_FAKE_PR_BLOCK: 'checks_failed' }), { prNumber: 1 }),
    );
    expect(ck).toMatchObject({ status: 'failed', reason: 'checks_failed' });
    expect((ck as { prUrl?: string | null }).prUrl).toContain('/pull/1');
  });

  it('외부에서 PR이 닫히면 실패, 사람이 머지했으면 MERGED로 처리', async () => {
    const t = await ticket(e, 'T-4', { 'd.txt': 'd\n' });
    const blocked = ghFor(e, { GH_FAKE_PR_BLOCK: 'pending' });
    await mergeTicketViaPr(e.ctx, prInput(e, t, blocked));
    await ghFor(e).run(e.dir, ['pr', 'close', '1']);
    const closed = await mergeTicketViaPr(e.ctx, prInput(e, t, ghFor(e), { prNumber: 1 }));
    expect(closed).toMatchObject({ status: 'failed', reason: 'pr_closed' });

    const t2 = await ticket(e, 'T-5', { 'e.txt': 'e\n' });
    await mergeTicketViaPr(e.ctx, prInput(e, t2, blocked));
    const num = getTicketBranch(e.kit.repo, t2.id)?.prNumber as number;
    await ghFor(e).run(e.dir, ['pr', 'merge', String(num), '--merge']);
    const human = await mergeTicketViaPr(e.ctx, prInput(e, t2, ghFor(e), { prNumber: num }));
    expect(human).toMatchObject({ status: 'merged', prNumber: num });
  });

  it('origin/<기본>이 앞서 충돌하면 머지를 중단하고 conflict', async () => {
    const t = await ticket(e, 'T-6', { 'shared.txt': 'ticket\n' });
    const other = path.join(e.root, 'other');
    cloneOrigin(e.bare, other);
    writeFileSync(path.join(other, 'shared.txt'), 'upstream\n');
    git(other, 'add', '-A');
    git(other, ...ID, 'commit', '-q', '-m', 'upstream');
    git(other, 'push', '-q', 'origin', 'HEAD:main');
    const r = await mergeTicketViaPr(e.ctx, prInput(e, t, ghFor(e)));
    expect(r).toMatchObject({ status: 'failed', reason: 'conflict', files: ['shared.txt'] });
    expect(git(t.wt, 'status', '--porcelain').trim()).toBe('');
  });

  it('시험·빌드 실패는 PR을 만들기 전에 verify_failed', async () => {
    const t = await ticket(e, 'T-7', { 'f.txt': 'f\n' });
    const r = await mergeTicketViaPr(
      e.ctx,
      prInput(e, t, ghFor(e), { runChecks: () => Promise.resolve({ ok: false, logTail: 'boom' }) }),
    );
    expect(r).toMatchObject({ status: 'failed', reason: 'verify_failed', logTail: 'boom' });
    expect(calls(e).filter((c) => c.args[0] === 'pr')).toHaveLength(0);
  });
});

describe('되돌리기 (09 8절) [FR-GIT-12]', () => {
  it('git revert --no-commit -m 1 적용, decisions.md는 HEAD 내용 유지, 재호출은 다시 적용하지 않음', async () => {
    const e = await setup({ remote: false });
    writeFileSync(path.join(e.dir, 'decisions.md'), '- 결정 A\n');
    git(e.dir, 'add', '-A');
    git(e.dir, ...ID, 'commit', '-q', '-m', 'decisions');
    const t = await ticket(e, 'T-8', { 'feat.txt': 'x\n', 'decisions.md': '- 결정 A\n- 결정 B\n' });
    const m = await mergeTicketIntoDefault(e.ctx, {
      projectId: e.projectId,
      projectDir: e.dir,
      worktreePath: t.wt,
      ticketKey: t.key,
      ticketId: t.id,
      defaultBranch: 'main',
      remote: false,
      message: buildCommitMessage({ kind: 'merge_default', summary: 'T-8', ticketKey: t.key }),
      isServerCommit: () => true,
    });
    expect(m.ok).toBe(true);
    const sha = (m as { mergeSha: string }).mergeSha;

    const rv = await ticket(e, 'T-9', {});
    // 되돌리기 worktree는 머지된 <기본>에서 분기해야 한다.
    git(rv.wt, 'merge', '-q', '--ff-only', 'main');
    const p = await prepareRevert(e.ctx, { worktreePath: rv.wt, mergeSha: sha });
    expect(p).toEqual({ ok: true, applied: true, conflictFiles: [] });
    expect(existsSync(path.join(rv.wt, 'feat.txt'))).toBe(false);
    expect(readFileSync(path.join(rv.wt, 'decisions.md'), 'utf8')).toBe('- 결정 A\n- 결정 B\n');
    const again = await prepareRevert(e.ctx, { worktreePath: rv.wt, mergeSha: sha });
    expect(again).toMatchObject({ ok: true, applied: false });
    const rv2 = await ticket(e, 'T-10', {});
    const bad = await prepareRevert(e.ctx, {
      worktreePath: rv2.wt,
      mergeSha: 'deadbeef'.repeat(5),
    });
    expect(bad.ok).toBe(false);
  });
});
