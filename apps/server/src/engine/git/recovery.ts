import { existsSync } from 'node:fs';
import type { GitContext } from './context.js';
import { abortMergeAndRestore } from './merge.js';
import { branchNameFor } from './worktree.js';
import { isAncestor, operationInProgress, out, revParse } from './util.js';

// 09 12절(FR-GIT-15): Git 작업을 먼저 하고 DB에 기록하므로(SY-4), 다시 시작할 때 로컬·원격 상태를 조회해 이어 간다.

export type MergeRecoveryAction =
  | 'restart' // 1단계부터(되돌림을 이미 수행함)
  | 'push' // 5.2절 8단계부터
  | 'cleanup' // 9단계(정리)부터
  | 'mark_deleted' // DB만 deleted로 기록
  | 'pr_merged' // 11절의 MERGED 처리
  | 'notify_admin'; // 원격을 조회할 수 없음 → T-C-06

export interface MergeRecovery {
  action: MergeRecoveryAction;
  /** 기본 브랜치에서 찾은 이번 티켓의 머지 commit */
  mergeSha?: string;
  message?: string;
}

export interface MergeRecoveryInput {
  projectDir: string;
  worktreePath?: string | null;
  ticketKey: string;
  defaultBranch: string;
  remote: boolean;
  /** PR 방식에서 gh로 조회한 PR 상태 */
  prState?: 'MERGED' | 'OPEN' | 'CLOSED' | null;
}

/** `<기본>`에서 `Ticket: <키>` trailer를 가진 머지 commit을 찾는다. 브랜치 끝이 알려져 있으면 두 번째 부모와도 대조한다. */
export async function findMergeCommitOnDefault(
  ctx: GitContext,
  cwd: string,
  defaultBranch: string,
  ticketKey: string,
  branchTip: string | null,
): Promise<string | null> {
  const r = await ctx.git.run(
    cwd,
    [
      'log',
      '-n',
      '200',
      '--merges',
      `--grep=^Ticket: ${ticketKey}$`,
      '--format=%H%x00%P%x00%B%x01',
      `refs/heads/${defaultBranch}`,
    ],
    { allowFailure: true },
  );
  if (r.code !== 0) return null;
  for (const rec of r.stdout.split('\x01')) {
    const [sha, parents, body] = rec.replace(/^\n/, '').split('\0');
    if (!sha || !parents || !body) continue;
    if (!body.split('\n').some((l) => l.trim() === `Ticket: ${ticketKey}`)) continue;
    const ps = parents.split(' ');
    if (branchTip && ps[1] !== branchTip) continue;
    return sha;
  }
  return null;
}

/**
 * 12절 표를 위에서부터 조회한다. 원격을 조회할 수 없으면 자동 재실행하지 않는다(`notify_admin`).
 * 되돌림이 필요한 경우(`restart`)는 5.2절의 방법(`merge --abort`, 티켓 브랜치로 복귀)을 여기서 수행한다.
 */
export async function recoverMerge(
  ctx: GitContext,
  input: MergeRecoveryInput,
): Promise<MergeRecovery> {
  const { git } = ctx;
  const cwd = input.projectDir;
  const branch = branchNameFor(input.ticketKey);
  if (input.remote) {
    const f = await git.run(cwd, ['fetch', 'origin'], { allowFailure: true });
    if (f.code !== 0) {
      return {
        action: 'notify_admin',
        message: `원격을 조회할 수 없어 자동으로 이어 가지 않습니다: ${f.stderr.trim().slice(0, 200)}`,
      };
    }
  }
  const branchTip = await revParse(git, cwd, `refs/heads/${branch}`);
  const merged = await findMergeCommitOnDefault(
    ctx,
    cwd,
    input.defaultBranch,
    input.ticketKey,
    branchTip,
  );
  const wt = input.worktreePath && existsSync(input.worktreePath) ? input.worktreePath : null;

  if (!merged) {
    if (input.prState === 'MERGED') return { action: 'pr_merged' };
    if (wt) {
      const midMerge = (await operationInProgress(git, wt, existsSync)) !== null;
      const head = await git.run(wt, ['symbolic-ref', '--quiet', '--short', 'HEAD'], {
        allowFailure: true,
      });
      if (midMerge || head.code !== 0) await abortMergeAndRestore(ctx, wt, input.ticketKey);
    }
    return { action: 'restart' };
  }
  if (input.prState === 'MERGED') return { action: 'pr_merged', mergeSha: merged };
  // 이번 머지가 원격 <기본>에 있는가
  const onOrigin = input.remote
    ? await isAncestor(git, cwd, merged, `refs/remotes/origin/${input.defaultBranch}`)
    : true;
  if (!onOrigin) {
    // 이번 머지는 로컬에만 있다. worktree가 중간 상태면 정리해 둔다.
    if (wt && (await operationInProgress(git, wt, existsSync)) !== null) {
      await abortMergeAndRestore(ctx, wt, input.ticketKey);
    }
    return { action: 'push', mergeSha: merged };
  }
  if (!branchTip) return { action: 'mark_deleted', mergeSha: merged };
  return { action: 'cleanup', mergeSha: merged };
}

/** 머지 commit이 이번 티켓 브랜치를 두 번째 부모로 가지는지(진단용) */
export async function mergeParents(ctx: GitContext, cwd: string, sha: string): Promise<string[]> {
  return (await out(ctx.git, cwd, ['rev-list', '--parents', '-n', '1', sha])).split(' ').slice(1);
}
