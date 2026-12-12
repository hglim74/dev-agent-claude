import type { GitContext } from './context.js';

// engine/git 공용 보조 함수. 모두 읽기 전용 조회다.

export type Git = GitContext['git'];

export async function out(git: Git, cwd: string, args: string[]): Promise<string> {
  return (await git.run(cwd, args)).stdout.trim();
}

export async function refExists(git: Git, cwd: string, ref: string): Promise<boolean> {
  const r = await git.run(cwd, ['show-ref', '--verify', '--quiet', ref], { allowFailure: true });
  return r.code === 0;
}

export async function revParse(git: Git, cwd: string, rev: string): Promise<string | null> {
  const r = await git.run(cwd, ['rev-parse', '--verify', '--quiet', `${rev}^{commit}`], {
    allowFailure: true,
  });
  return r.code === 0 ? r.stdout.trim() : null;
}

export async function hasOrigin(git: Git, cwd: string): Promise<boolean> {
  const r = await git.run(cwd, ['remote'], { allowFailure: true });
  return (
    r.code === 0 &&
    r.stdout
      .split('\n')
      .map((s) => s.trim())
      .includes('origin')
  );
}

export async function isAncestor(git: Git, cwd: string, a: string, b: string): Promise<boolean> {
  return (
    (await git.run(cwd, ['merge-base', '--is-ancestor', a, b], { allowFailure: true })).code === 0
  );
}

/** 브랜치가 checkout된 worktree 경로(없으면 null) */
export async function worktreeHolding(
  git: Git,
  cwd: string,
  branch: string,
): Promise<string | null> {
  const txt = await out(git, cwd, ['worktree', 'list', '--porcelain']);
  let cur: string | null = null;
  for (const line of txt.split('\n')) {
    if (line.startsWith('worktree ')) cur = line.slice('worktree '.length);
    else if (line === `branch refs/heads/${branch}`) return cur;
  }
  return null;
}

/** `git status --porcelain`의 변경 경로 목록(`.gitignore` 대상 제외, 미추적 포함) */
export async function dirtyFiles(git: Git, cwd: string): Promise<string[]> {
  const r = await git.run(cwd, ['status', '--porcelain', '-z', '--untracked-files=all']);
  return r.stdout
    .split('\0')
    .filter((x) => x.length >= 4)
    .map((x) => x.slice(3));
}

/** 진행 중인 merge·revert·cherry-pick·rebase 표시 중 하나라도 있는가 */
export async function operationInProgress(
  git: Git,
  cwd: string,
  existsSync: (p: string) => boolean,
): Promise<string | null> {
  for (const name of [
    'MERGE_HEAD',
    'REVERT_HEAD',
    'CHERRY_PICK_HEAD',
    'rebase-merge',
    'rebase-apply',
  ]) {
    const p = (await git.run(cwd, ['rev-parse', '--git-path', name])).stdout.trim();
    const abs = p.startsWith('/') ? p : `${cwd}/${p}`;
    if (existsSync(abs)) return name;
  }
  return null;
}
