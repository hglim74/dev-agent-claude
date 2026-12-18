import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { SystemGitCli } from '../../src/adapters/git/index.js';
import {
  PausedWorktrees,
  ProjectGitMutex,
  stashLeftoverChanges,
  type GitContext,
} from '../../src/engine/git/index.js';
import { createAiSession, latestSessionByCwd } from '../../src/db/repos/index.js';
import { makeKit } from '../harness/queue-kit.js';
import { git } from '../harness/bare-repo.js';
import { getTestRoot } from '../harness/test-root.js';

const ID = ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid'];
let seq = 0;

function repoDir(): string {
  const dir = path.join(getTestRoot().root, `stash-${++seq}`);
  mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  writeFileSync(path.join(dir, 'a.txt'), 'a\n');
  git(dir, 'add', '-A');
  git(dir, ...ID, 'commit', '-q', '-m', 'init');
  return dir;
}

const ctx = (): GitContext => ({
  git: new SystemGitCli(),
  mutex: new ProjectGitMutex(),
  paused: new PausedWorktrees(),
});

describe('하위 티켓 잔여 변경 보관(19 핵심 결정 7)', () => {
  it('미커밋 변경(수정·미추적)을 stash로 보관하고 작업 트리를 깨끗하게 만든다', async () => {
    const dir = repoDir();
    writeFileSync(path.join(dir, 'a.txt'), 'changed\n');
    writeFileSync(path.join(dir, 'new.txt'), 'new\n');
    const r = await stashLeftoverChanges(ctx(), { worktreePath: dir, previousKey: 'SHOP-2' });
    expect(r).toMatchObject({ ok: true, stashed: true });
    expect(existsSync(path.join(dir, 'new.txt'))).toBe(false);
    expect(git(dir, 'status', '--porcelain').trim()).toBe('');
    expect(git(dir, 'stash', 'list')).toContain('devserver: SHOP-2 잔여 변경');
  });

  it('변경이 없으면 아무것도 하지 않는다', async () => {
    const dir = repoDir();
    const r = await stashLeftoverChanges(ctx(), { worktreePath: dir, previousKey: 'SHOP-2' });
    expect(r).toEqual({ ok: true, stashed: false, files: [] });
    expect(git(dir, 'stash', 'list').trim()).toBe('');
  });

  it('진행 중인 merge 등이 있으면 건드리지 않는다', async () => {
    const dir = repoDir();
    git(dir, 'checkout', '-q', '-b', 'other');
    writeFileSync(path.join(dir, 'a.txt'), 'other\n');
    git(dir, ...ID, 'commit', '-q', '-am', 'o');
    git(dir, 'checkout', '-q', 'main');
    writeFileSync(path.join(dir, 'a.txt'), 'main\n');
    git(dir, ...ID, 'commit', '-q', '-am', 'm');
    try {
      git(dir, ...ID, 'merge', 'other');
    } catch {
      /* 충돌이 목적 */
    }
    const r = await stashLeftoverChanges(ctx(), { worktreePath: dir, previousKey: 'SHOP-2' });
    expect(r).toMatchObject({ ok: true, stashed: false });
    expect(git(dir, 'stash', 'list').trim()).toBe('');
  });

  it('latestSessionByCwd: 같은 작업 폴더에서 가장 최근 세션의 티켓을 돌려준다', async () => {
    const kit = await makeKit();
    const p = kit.project();
    const t1 = kit.ticket(p.id);
    const t2 = kit.ticket(p.id);
    expect(latestSessionByCwd(kit.repo, '/wt/x')).toBeUndefined();
    createAiSession(kit.repo, {
      id: 's1',
      projectId: p.id,
      ticketId: t1.id,
      cwd: '/wt/x',
      persona: 'impl_general',
    });
    expect(latestSessionByCwd(kit.repo, '/wt/x')?.ticketId).toBe(t1.id);
    createAiSession(kit.repo, {
      id: 's2',
      projectId: p.id,
      ticketId: t2.id,
      cwd: '/wt/x',
      persona: 'impl_general',
    });
    expect(latestSessionByCwd(kit.repo, '/wt/x')?.ticketId).toBe(t2.id);
    expect(latestSessionByCwd(kit.repo, '/wt/y')).toBeUndefined();
  });
});
