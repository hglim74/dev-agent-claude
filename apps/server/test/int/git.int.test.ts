import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { GitError, SystemGitCli, forbiddenGitUsage } from '../../src/adapters/git/index.js';
import { getTicketBranch, listTicketCommits } from '../../src/db/repos/vcs.js';
import {
  ProjectGitMutex,
  PausedWorktrees,
  buildCommitMessage,
  commitWorktree,
  createTicketWorktree,
  ensureWorktree,
  isSecretPath,
  parseStatusZ,
  type GitContext,
} from '../../src/engine/git/index.js';
import { makeKit, type Kit } from '../harness/queue-kit.js';
import { cloneOrigin, createBareOrigin, git } from '../harness/bare-repo.js';
import { getTestRoot } from '../harness/test-root.js';

const ID = ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid'];
let seq = 0;

interface Env {
  kit: Kit;
  ctx: GitContext;
  dir: string;
  root: string;
  projectId: string;
  ticketId: string;
}

async function setup(opts: { remote?: boolean } = {}): Promise<Env> {
  const root = path.join(getTestRoot().root, `git-${++seq}`);
  mkdirSync(root, { recursive: true });
  const dir = path.join(root, 'proj');
  if (opts.remote === false) {
    mkdirSync(dir);
    git(dir, 'init', '-q', '-b', 'main');
    writeFileSync(path.join(dir, 'README.md'), '# x\n');
    writeFileSync(path.join(dir, '.gitignore'), '.env\nlocal.cfg\n');
    git(dir, 'add', '-A');
    git(dir, ...ID, 'commit', '-q', '-m', 'init');
  } else {
    const bare = createBareOrigin();
    cloneOrigin(bare, dir);
    writeFileSync(path.join(dir, '.gitignore'), '.env\nlocal.cfg\n');
    git(dir, 'add', '-A');
    git(dir, ...ID, 'commit', '-q', '-m', 'ignore');
    git(dir, 'push', '-q', 'origin', 'main');
  }
  git(dir, 'config', 'user.name', 't');
  git(dir, 'config', 'user.email', 't@example.invalid');
  const kit = await makeKit();
  const p = kit.project();
  const t = kit.ticket(p.id);
  const ctx: GitContext = {
    git: new SystemGitCli(),
    mutex: new ProjectGitMutex(),
    paused: new PausedWorktrees(),
    repo: kit.repo,
  };
  return { kit, ctx, dir, root, projectId: p.id, ticketId: t.id };
}

const input = (e: Env, over: Record<string, unknown> = {}) => ({
  projectId: e.projectId,
  projectDir: e.dir,
  slug: 'proj',
  worktreeRoot: path.join(e.root, 'worktrees'),
  ticketKey: 'SHOP-12',
  ticketId: e.ticketId,
  defaultBranch: 'main',
  ...over,
});

describe('git CLI 어댑터 (GP-2) [FR-GIT-1·2·4~11·13·15~17]', () => {
  it('금지 명령은 실행 전에 거부한다', () => {
    for (const a of [
      ['push', '--force', 'origin', 'x'],
      ['branch', '-D', 'x'],
      ['worktree', 'remove', '--force', 'p'],
      ['reset', '--hard'],
      ['clean', '-fd'],
      ['rebase', 'main'],
      ['commit', '--amend'],
      ['commit', '--no-verify', '-m', 'x'],
      ['-c', 'a=b', 'reset', '--hard'],
    ]) {
      expect(forbiddenGitUsage(a), a.join(' ')).not.toBeNull();
    }
    expect(forbiddenGitUsage(['push', 'origin', 'x'])).toBeNull();
    expect(forbiddenGitUsage(['reset', '--soft', 'HEAD~1'])).toBeNull();
    expect(forbiddenGitUsage(['worktree', 'remove', 'p'])).toBeNull();
  });

  it('금지 명령 실행은 GitError', async () => {
    await expect(new SystemGitCli().run('/tmp', ['clean', '-fd'])).rejects.toBeInstanceOf(GitError);
  });
});

describe('worktree 생성·재생성 (09 4.1·4.2절) [FR-GIT-1·2·4~11·13·15~17]', () => {
  let e: Env;
  beforeEach(async () => {
    e = await setup();
  });

  it('원격이 있으면 fetch 후 ticket/<키> 브랜치와 worktree를 만들고 기록한다', async () => {
    const r = await createTicketWorktree(e.ctx, input(e));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.branch).toBe('ticket/SHOP-12');
    expect(r.worktreePath).toBe(path.join(e.root, 'worktrees', 'proj', 'SHOP-12'));
    expect(existsSync(path.join(r.worktreePath, 'README.md'))).toBe(true);
    expect(git(r.worktreePath, 'rev-parse', '--abbrev-ref', 'HEAD').trim()).toBe('ticket/SHOP-12');
    expect(r.baseCommit).toBe(git(e.dir, 'rev-parse', 'main').trim());
    // 추적 설정이 없다(--no-track)
    expect(
      (
        await e.ctx.git.run(e.dir, ['config', '--get', 'branch.ticket/SHOP-12.remote'], {
          allowFailure: true,
        })
      ).code,
    ).toBe(1);
    const row = getTicketBranch(e.kit.repo, e.ticketId);
    expect(row).toMatchObject({
      state: 'active',
      baseCommit: r.baseCommit,
      worktreePath: r.worktreePath,
    });
    // info/attributes
    const attrs = readFileSync(path.join(e.dir, '.git', 'info', 'attributes'), 'utf8');
    expect(attrs).toContain('decisions.md merge=union');
  });

  it('info/attributes에 줄이 이미 있으면 중복해서 쓰지 않는다', async () => {
    await createTicketWorktree(e.ctx, input(e));
    const t2 = e.kit.ticket(e.projectId);
    await createTicketWorktree(e.ctx, input(e, { ticketKey: 'SHOP-13', ticketId: t2.id }));
    const attrs = readFileSync(path.join(e.dir, '.git', 'info', 'attributes'), 'utf8');
    expect(attrs.split('\n').filter((l) => l === 'decisions.md merge=union')).toHaveLength(1);
  });

  it('로컬이 원격보다 뒤처졌으면 fast-forward한 뒤 분기한다', async () => {
    const other = path.join(e.root, 'other');
    cloneOrigin(git(e.dir, 'remote', 'get-url', 'origin').trim(), other);
    writeFileSync(path.join(other, 'new.txt'), 'n\n');
    git(other, 'add', '-A');
    git(other, ...ID, 'commit', '-q', '-m', 'upstream');
    git(other, 'push', '-q', 'origin', 'main');
    const tip = git(other, 'rev-parse', 'HEAD').trim();
    const r = await createTicketWorktree(e.ctx, input(e));
    expect(r.ok && r.baseCommit).toBe(tip);
    expect(git(e.dir, 'rev-parse', 'main').trim()).toBe(tip);
    expect(existsSync(path.join(e.dir, 'new.txt'))).toBe(true);
  });

  it('로컬이 앞서 있으면 로컬에서 분기한다', async () => {
    writeFileSync(path.join(e.dir, 'l.txt'), 'l\n');
    git(e.dir, 'add', '-A');
    git(e.dir, ...ID, 'commit', '-q', '-m', 'local only');
    const r = await createTicketWorktree(e.ctx, input(e));
    expect(r.ok && r.baseCommit).toBe(git(e.dir, 'rev-parse', 'main').trim());
  });

  it('로컬과 원격이 갈라지면 diverged로 실패하고 아무것도 만들지 않는다', async () => {
    const other = path.join(e.root, 'other');
    cloneOrigin(git(e.dir, 'remote', 'get-url', 'origin').trim(), other);
    writeFileSync(path.join(other, 'a.txt'), 'a\n');
    git(other, 'add', '-A');
    git(other, ...ID, 'commit', '-q', '-m', 'remote side');
    git(other, 'push', '-q', 'origin', 'main');
    writeFileSync(path.join(e.dir, 'b.txt'), 'b\n');
    git(e.dir, 'add', '-A');
    git(e.dir, ...ID, 'commit', '-q', '-m', 'local side');
    const r = await createTicketWorktree(e.ctx, input(e));
    expect(r).toMatchObject({ ok: false, reason: 'diverged' });
    expect(git(e.dir, 'branch', '--list', 'ticket/*').trim()).toBe('');
    expect(getTicketBranch(e.kit.repo, e.ticketId)).toBeUndefined();
  });

  it('서버가 기록하지 않은 같은 이름 브랜치는 덮어쓰지 않는다', async () => {
    git(e.dir, 'branch', 'ticket/SHOP-12');
    const r = await createTicketWorktree(e.ctx, input(e));
    expect(r).toMatchObject({ ok: false, reason: 'branch_exists' });
  });

  it('worktreeCopyFiles: 무시 대상 파일만 복사하고, 아니면 거부하며 되돌린다', async () => {
    writeFileSync(path.join(e.dir, '.env'), 'SECRET=1\n');
    writeFileSync(path.join(e.dir, 'local.cfg'), 'c\n');
    const ok = await createTicketWorktree(
      e.ctx,
      input(e, { copyFiles: ['.env', 'local.cfg', 'missing.cfg'] }),
    );
    expect(ok.ok).toBe(true);
    if (!ok.ok) return;
    expect(readFileSync(path.join(ok.worktreePath, '.env'), 'utf8')).toBe('SECRET=1\n');
    expect(ok.warnings.some((w) => w.includes('missing.cfg'))).toBe(true);

    const t2 = e.kit.ticket(e.projectId);
    const bad = await createTicketWorktree(
      e.ctx,
      input(e, { ticketKey: 'SHOP-13', ticketId: t2.id, copyFiles: ['README.md'] }),
    );
    expect(bad).toMatchObject({ ok: false, reason: 'copy_rejected' });
    expect(existsSync(path.join(e.root, 'worktrees', 'proj', 'SHOP-13'))).toBe(false);
    expect(git(e.dir, 'branch', '--list', 'ticket/SHOP-13').trim()).toBe('');
    expect(getTicketBranch(e.kit.repo, t2.id)).toBeUndefined();

    const esc = await createTicketWorktree(
      e.ctx,
      input(e, {
        ticketKey: 'SHOP-14',
        ticketId: e.kit.ticket(e.projectId).id,
        copyFiles: ['../x'],
      }),
    );
    expect(esc).toMatchObject({ ok: false, reason: 'copy_rejected' });
  });

  it('setupCommand 실패는 worktree와 브랜치를 되돌린다', async () => {
    const r = await createTicketWorktree(
      e.ctx,
      input(e, { runSetup: async () => ({ ok: false, message: 'npm ci 실패' }) }),
    );
    expect(r).toMatchObject({ ok: false, reason: 'setup_failed', message: 'npm ci 실패' });
    expect(existsSync(path.join(e.root, 'worktrees', 'proj', 'SHOP-12'))).toBe(false);
    expect(git(e.dir, 'branch', '--list', 'ticket/SHOP-12').trim()).toBe('');
  });

  it('하위 티켓은 상위 브랜치 HEAD에서 분기한다(원격 fetch 없음)', async () => {
    const parent = await createTicketWorktree(e.ctx, input(e));
    expect(parent.ok).toBe(true);
    if (!parent.ok) return;
    writeFileSync(path.join(parent.worktreePath, 'p.txt'), 'p\n');
    const c = await commitWorktree(e.ctx, {
      projectId: e.projectId,
      worktreePath: parent.worktreePath,
      message: buildCommitMessage({
        kind: 'implement_feat',
        summary: '상위',
        ticketKey: 'SHOP-12',
      }),
    });
    expect(c.ok && c.committed).toBe(true);
    const sub = e.kit.ticket(e.projectId, {
      type: 'subtask',
      parentId: e.ticketId,
      planOrder: 1,
    } as never);
    const r = await createTicketWorktree(
      e.ctx,
      input(e, { ticketKey: 'SHOP-13', ticketId: sub.id, parentKey: 'SHOP-12' }),
    );
    expect(r.ok && r.baseCommit).toBe(c.ok ? c.sha : '');
    expect(r.ok && existsSync(path.join(r.worktreePath, 'p.txt'))).toBe(true);
    const missing = await createTicketWorktree(
      e.ctx,
      input(e, {
        ticketKey: 'SHOP-14',
        ticketId: e.kit.ticket(e.projectId).id,
        parentKey: 'SHOP-99',
      }),
    );
    expect(missing).toMatchObject({ ok: false, reason: 'parent_missing' });
  });

  it('폴더가 사라지면 prune 후 같은 브랜치로 다시 만들고 recreated=true', async () => {
    const r = await createTicketWorktree(e.ctx, input(e, { copyFiles: ['local.cfg'] }));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    writeFileSync(path.join(e.dir, 'local.cfg'), 'c\n');
    const { rmSync } = await import('node:fs');
    rmSync(r.worktreePath, { recursive: true, force: true });
    const again = await createTicketWorktree(e.ctx, input(e, { copyFiles: ['local.cfg'] }));
    expect(again.ok).toBe(true);
    if (!again.ok) return;
    expect(again.recreated).toBe(true);
    expect(again.warnings[0]).toContain('미커밋 변경');
    expect(existsSync(path.join(again.worktreePath, 'local.cfg'))).toBe(true);
    expect(git(again.worktreePath, 'rev-parse', '--abbrev-ref', 'HEAD').trim()).toBe(
      'ticket/SHOP-12',
    );
  });

  it('폴더가 그대로면 건드리지 않고(recreated=false) 미커밋 변경을 보존한다', async () => {
    const r = await createTicketWorktree(e.ctx, input(e));
    if (!r.ok) throw new Error('x');
    writeFileSync(path.join(r.worktreePath, 'wip.txt'), 'wip\n');
    const again = await ensureWorktree(e.ctx, input(e));
    expect(again).toMatchObject({ ok: true, recreated: false });
    expect(existsSync(path.join(r.worktreePath, 'wip.txt'))).toBe(true);
  });

  it('다른 브랜치가 checkout된 폴더는 wrong_head', async () => {
    const r = await createTicketWorktree(e.ctx, input(e));
    if (!r.ok) throw new Error('x');
    git(r.worktreePath, 'switch', '-q', '-c', 'other');
    expect(await ensureWorktree(e.ctx, input(e))).toMatchObject({
      ok: false,
      reason: 'wrong_head',
    });
  });

  it('같은 프로젝트의 동시 생성도 모두 성공한다(직렬 구간)', async () => {
    const ts = [0, 1, 2, 3].map(() => e.kit.ticket(e.projectId));
    const rs = await Promise.all(
      ts.map((t, i) =>
        createTicketWorktree(e.ctx, input(e, { ticketKey: `SHOP-2${i}`, ticketId: t.id })),
      ),
    );
    expect(rs.every((r) => r.ok)).toBe(true);
  });
});

describe('서버 commit (09 3.2절·4.2절) [FR-GIT-1·2·4~11·13·15~17]', () => {
  let e: Env;
  let wt: string;
  beforeEach(async () => {
    e = await setup({ remote: false });
    const r = await createTicketWorktree(e.ctx, input(e, { copyFiles: ['local.cfg'] }));
    if (!r.ok) throw new Error(r.message);
    wt = r.worktreePath;
  });

  const msg = (over: Record<string, unknown> = {}) =>
    buildCommitMessage({
      kind: 'implement_feat',
      summary: '기능',
      ticketKey: 'SHOP-12',
      runId: 'R1',
      ...over,
    } as never);

  it('변경 전체를 commit하고 trailer·DB 기록을 남긴다', async () => {
    mkdirSync(path.join(wt, 'src'));
    writeFileSync(path.join(wt, 'src', 'a.ts'), 'a\n');
    writeFileSync(path.join(wt, 'README.md'), 'changed\n');
    const r = await commitWorktree(e.ctx, {
      projectId: e.projectId,
      worktreePath: wt,
      expectedBranch: 'ticket/SHOP-12',
      message: msg(),
      ticketId: e.ticketId,
    });
    expect(r).toMatchObject({ ok: true, committed: true, empty: false });
    if (!r.ok || !r.committed) return;
    expect(r.files.sort()).toEqual(['README.md', 'src/a.ts']);
    expect(git(wt, 'log', '-1', '--format=%s').trim()).toBe('feat(app): 기능 [SHOP-12]');
    expect(git(wt, 'log', '-1', '--format=%(trailers:key=Ticket,valueonly)').trim()).toBe(
      'SHOP-12',
    );
    expect(git(wt, 'status', '--porcelain').trim()).toBe('');
    expect(listTicketCommits(e.kit.repo, e.ticketId).map((c) => c.sha)).toEqual([r.sha]);
    expect(getTicketBranch(e.kit.repo, e.ticketId)?.headCommit).toBe(r.sha);
  });

  it('plan.md·spec-plan.md·worktreeCopyFiles는 commit에서 제외한다', async () => {
    writeFileSync(path.join(wt, 'plan.md'), '- [ ] x\n');
    writeFileSync(path.join(wt, 'spec-plan.md'), '- [ ] y\n');
    writeFileSync(path.join(wt, 'extra.txt'), 'e\n');
    writeFileSync(path.join(wt, 'keep.txt'), 'k\n');
    const r = await commitWorktree(e.ctx, {
      projectId: e.projectId,
      worktreePath: wt,
      message: msg(),
      excludePaths: ['extra.txt'],
    });
    expect(r.ok && r.committed && r.files).toEqual(['keep.txt']);
    const tracked = git(wt, 'ls-files').split('\n');
    expect(tracked).not.toContain('plan.md');
    expect(tracked).not.toContain('extra.txt');
  });

  it('변경이 없으면 commit하지 않고, allowEmpty면 빈 commit을 만든다', async () => {
    const head = git(wt, 'rev-parse', 'HEAD').trim();
    const none = await commitWorktree(e.ctx, {
      projectId: e.projectId,
      worktreePath: wt,
      message: msg(),
    });
    expect(none).toMatchObject({ ok: true, committed: false, sha: head });
    const empty = await commitWorktree(e.ctx, {
      projectId: e.projectId,
      worktreePath: wt,
      message: msg(),
      allowEmpty: true,
    });
    expect(empty).toMatchObject({ ok: true, committed: true, empty: true });
    expect(git(wt, 'rev-parse', 'HEAD').trim()).not.toBe(head);
  });

  it('비밀 파일 패턴이 있으면 commit하지 않고 파일명을 알린다', async () => {
    writeFileSync(path.join(wt, 'release.jks'), 'k');
    writeFileSync(path.join(wt, 'ok.txt'), 'o');
    const r = await commitWorktree(e.ctx, {
      projectId: e.projectId,
      worktreePath: wt,
      message: msg(),
    });
    expect(r).toMatchObject({ ok: false, reason: 'secret_files', files: ['release.jks'] });
    expect(git(wt, 'log', '--oneline').trim().split('\n')).toHaveLength(1);
  });

  it('HEAD가 다른 브랜치면 commit하지 않는다', async () => {
    writeFileSync(path.join(wt, 'x.txt'), 'x');
    const r = await commitWorktree(e.ctx, {
      projectId: e.projectId,
      worktreePath: wt,
      expectedBranch: 'ticket/OTHER-1',
      message: msg(),
    });
    expect(r).toMatchObject({ ok: false, reason: 'wrong_head' });
  });

  it('일시정지·대기 중인 worktree에는 commit하지 않는다(4.2절)', async () => {
    writeFileSync(path.join(wt, 'x.txt'), 'x');
    e.ctx.paused.hold(wt, 'paused');
    const r = await commitWorktree(e.ctx, {
      projectId: e.projectId,
      worktreePath: wt,
      message: msg(),
    });
    expect(r).toMatchObject({ ok: false, reason: 'paused' });
    expect(git(wt, 'status', '--porcelain').trim()).toBe('?? x.txt');
    e.ctx.paused.release(wt);
    const again = await commitWorktree(e.ctx, {
      projectId: e.projectId,
      worktreePath: wt,
      message: msg(),
    });
    expect(again.ok && again.committed).toBe(true);
  });

  it('AI가 index에 올려 둔 제외 대상은 commit에 섞지 않고 중단한다', async () => {
    writeFileSync(path.join(wt, 'plan.md'), 'p');
    git(wt, 'add', '-f', 'plan.md');
    writeFileSync(path.join(wt, 'x.txt'), 'x');
    const r = await commitWorktree(e.ctx, {
      projectId: e.projectId,
      worktreePath: wt,
      message: msg(),
    });
    expect(r).toMatchObject({ ok: false, reason: 'unexpected_staged', files: ['plan.md'] });
  });

  it('이름 변경·삭제·공백 경로도 처리한다', async () => {
    writeFileSync(path.join(wt, 'a b.txt'), 'a');
    await commitWorktree(e.ctx, { projectId: e.projectId, worktreePath: wt, message: msg() });
    git(wt, 'mv', 'a b.txt', 'c d.txt');
    const r = await commitWorktree(e.ctx, {
      projectId: e.projectId,
      worktreePath: wt,
      message: msg(),
    });
    expect(r, JSON.stringify(r)).toMatchObject({ ok: true, committed: true });
    expect(git(wt, 'ls-files').trim()).toContain('c d.txt');
    expect(git(wt, 'ls-files')).not.toContain('a b.txt');
  });
});

describe('순수 함수 [FR-GIT-1·2·4~11·13·15~17]', () => {
  it('parseStatusZ: 이름 변경은 옛 경로도 돌려준다', () => {
    expect(parseStatusZ('R  new.txt\0old.txt\0?? u.txt\0 M m.txt\0').map((x) => x.path)).toEqual([
      'new.txt',
      'old.txt',
      'u.txt',
      'm.txt',
    ]);
  });
  it('isSecretPath', () => {
    for (const p of [
      '.env',
      '.env.local',
      'a/.env',
      'x.jks',
      'a/b.keystore',
      'key.properties',
      'sa-service-account-1.json',
      '.claude/settings.local.json',
      '.claude-plan-logs/x',
    ]) {
      expect(isSecretPath(p), p).toBe(true);
    }
    for (const p of ['.env.example', 'src/env.ts', 'a.json', '.claude/settings.json']) {
      expect(isSecretPath(p), p).toBe(false);
    }
  });
});
