import { updateTicketBranch } from '../../db/repos/vcs.js';
import type { GitContext } from './context.js';
import { branchNameFor } from './worktree.js';
import { dirtyFiles, isAncestor, revParse } from './util.js';
import { existsSync } from 'node:fs';

// 09 7절(FR-GIT-11): 머지가 확인된 브랜치만 지운다. `branch -D`·`worktree remove --force`는 쓰지 않는다(GP-2).
// 하나라도 확인할 수 없으면 삭제하지 않고 이유를 돌려준다. 호출자는 경고 코멘트만 남기고 티켓은 `done`을 유지한다.

export type KeepReason =
  | 'not_done' // DG-1
  | 'not_in_default' // DG-2
  | 'not_in_origin_default' // DG-3
  | 'remote_branch_ahead' // DG-4
  | 'dirty_worktree' // DG-5
  | 'fetch_failed'
  | 'remove_failed'
  | 'paused'
  | 'git_error';

export type DeleteResult =
  | { ok: true; deleted: true; remoteDeleted: boolean; tip: string | null }
  | { ok: false; deleted: false; reason: KeepReason; message: string; files?: string[] };

export interface DeleteBranchInput {
  projectId: string;
  projectDir: string;
  /** 없으면 worktree 없이 브랜치만 판정한다 */
  worktreePath?: string | null;
  ticketKey: string;
  ticketId?: string;
  defaultBranch: string;
  remote: boolean;
  /** DG-1 */
  ticketDone: boolean;
}

const keep = (reason: KeepReason, message: string, files?: string[]): DeleteResult => ({
  ok: false,
  deleted: false,
  reason,
  message,
  files,
});

/** 7.1절: 요청 티켓 브랜치의 자동 삭제(DG-1~5). 삭제하면 `state='deleted'`, `worktree_path=NULL`. */
export async function deleteMergedTicketBranch(
  ctx: GitContext,
  input: DeleteBranchInput,
): Promise<DeleteResult> {
  const { git } = ctx;
  const branch = branchNameFor(input.ticketKey);
  const ref = `refs/heads/${branch}`;
  const cwd = input.projectDir;
  if (!input.ticketDone)
    return mark(ctx, input, keep('not_done', '티켓이 완료(done)되지 않았습니다.'));
  if (input.worktreePath && ctx.paused.isHeld(input.worktreePath)) {
    return keep('paused', '일시정지·대기 중인 worktree는 지우지 않습니다.');
  }
  if (input.remote) {
    const f = await git.run(cwd, ['fetch', 'origin'], { allowFailure: true });
    if (f.code !== 0)
      return mark(
        ctx,
        input,
        keep('fetch_failed', `git fetch 실패: ${f.stderr.trim().slice(0, 300)}`),
      );
  }
  const tip = await revParse(git, cwd, ref);
  if (!tip) {
    // 이미 지워짐
    markDeleted(ctx, input);
    return { ok: true, deleted: true, remoteDeleted: false, tip: null };
  }
  if (!(await isAncestor(git, cwd, tip, `refs/heads/${input.defaultBranch}`))) {
    return mark(
      ctx,
      input,
      keep('not_in_default', '브랜치 끝이 기본 브랜치에 아직 포함되지 않았습니다.'),
    );
  }
  let remoteTip: string | null = null;
  if (input.remote) {
    if (!(await isAncestor(git, cwd, tip, `refs/remotes/origin/${input.defaultBranch}`))) {
      return mark(
        ctx,
        input,
        keep('not_in_origin_default', '브랜치 끝이 원격 기본 브랜치에 아직 포함되지 않았습니다.'),
      );
    }
    remoteTip = await revParse(git, cwd, `refs/remotes/origin/${branch}`);
    if (
      remoteTip &&
      !(await isAncestor(git, cwd, remoteTip, `refs/remotes/origin/${input.defaultBranch}`))
    ) {
      return mark(
        ctx,
        input,
        keep('remote_branch_ahead', '원격 티켓 브랜치에 기본 브랜치에 없는 commit이 있습니다.'),
      );
    }
  }
  const wt = input.worktreePath;
  if (wt && existsSync(wt)) {
    const dirty = await dirtyFiles(git, wt);
    if (dirty.length > 0) {
      return mark(
        ctx,
        input,
        keep('dirty_worktree', 'worktree에 미커밋·미추적 파일이 있습니다.', dirty),
      );
    }
    const rm = await git.run(cwd, ['worktree', 'remove', wt], { allowFailure: true });
    if (rm.code !== 0)
      return mark(
        ctx,
        input,
        keep('remove_failed', `worktree 제거 실패: ${rm.stderr.trim().slice(0, 300)}`),
      );
  } else if (wt) {
    await git.run(cwd, ['worktree', 'prune'], { allowFailure: true });
  }
  // 로컬: 예상 해시를 지정한 삭제(GP-3). `git branch -d`는 upstream 기준 판정이라 쓰지 않는다.
  const del = await git.run(cwd, ['update-ref', '-d', ref, tip], { allowFailure: true });
  if (del.code !== 0)
    return mark(
      ctx,
      input,
      keep('git_error', `브랜치 삭제 실패: ${del.stderr.trim().slice(0, 300)}`),
    );
  let remoteDeleted = false;
  if (input.remote && remoteTip) {
    const r = await git.run(
      cwd,
      ['push', `--force-with-lease=${ref}:${remoteTip}`, 'origin', `:${ref}`],
      { allowFailure: true },
    );
    remoteDeleted = r.code === 0;
  }
  markDeleted(ctx, input);
  return { ok: true, deleted: true, remoteDeleted, tip };
}

function markDeleted(ctx: GitContext, input: { ticketId?: string }): void {
  if (ctx.repo && input.ticketId) {
    updateTicketBranch(ctx.repo, input.ticketId, { state: 'deleted', worktreePath: null });
  }
}

/** 머지했으나 지우지 못했으면 `merged`로 두고 다음 `fetch` 때 다시 판정한다(7.1절). */
function mark(ctx: GitContext, input: { ticketId?: string }, r: DeleteResult): DeleteResult {
  if (ctx.repo && input.ticketId && !r.ok && r.reason !== 'not_done' && r.reason !== 'paused') {
    updateTicketBranch(ctx.repo, input.ticketId, { state: 'merged' });
  }
  return r;
}

export interface DeleteChildInput {
  projectDir: string;
  worktreePath?: string | null;
  childKey: string;
  parentKey: string;
  childId?: string;
  /** SG-1 */
  childDone: boolean;
}

/** 7.3절: `merge_sub` 직후 하위 브랜치 삭제(SG-1~3). 원격 삭제 없음. */
export async function deleteMergedChildBranch(
  ctx: GitContext,
  input: DeleteChildInput,
): Promise<DeleteResult> {
  const { git } = ctx;
  const ref = `refs/heads/${branchNameFor(input.childKey)}`;
  const parentRef = `refs/heads/${branchNameFor(input.parentKey)}`;
  const cwd = input.projectDir;
  if (!input.childDone) return keep('not_done', '하위 티켓이 완료(done)되지 않았습니다.');
  const tip = await revParse(git, cwd, ref);
  if (!tip) {
    markDeleted(ctx, { ticketId: input.childId });
    return { ok: true, deleted: true, remoteDeleted: false, tip: null };
  }
  const keepMerged = (r: DeleteResult): DeleteResult => mark(ctx, { ticketId: input.childId }, r);
  if (!(await isAncestor(git, cwd, tip, parentRef))) {
    return keepMerged(
      keep('not_in_default', '하위 브랜치 끝이 상위 브랜치에 포함되지 않았습니다.'),
    );
  }
  const wt = input.worktreePath;
  if (wt && existsSync(wt)) {
    const dirty = await dirtyFiles(git, wt);
    if (dirty.length > 0)
      return keepMerged(keep('dirty_worktree', 'worktree에 미커밋·미추적 파일이 있습니다.', dirty));
    const rm = await git.run(cwd, ['worktree', 'remove', wt], { allowFailure: true });
    if (rm.code !== 0)
      return keepMerged(
        keep('remove_failed', `worktree 제거 실패: ${rm.stderr.trim().slice(0, 300)}`),
      );
  }
  const del = await git.run(cwd, ['update-ref', '-d', ref, tip], { allowFailure: true });
  if (del.code !== 0)
    return keepMerged(keep('git_error', `브랜치 삭제 실패: ${del.stderr.trim().slice(0, 300)}`));
  markDeleted(ctx, { ticketId: input.childId });
  return { ok: true, deleted: true, remoteDeleted: false, tip };
}

export interface PreserveInput {
  projectDir: string;
  worktreePath?: string | null;
  ticketKey: string;
  ticketId?: string;
  remote: boolean;
  /** 하위 티켓·릴리즈는 push하지 않는다(7.2절) */
  push: boolean;
}

export type PreserveResult = {
  ok: true;
  /** worktree를 지웠는가(미커밋 변경이 있으면 기한 없이 유지) */
  worktreeRemoved: boolean;
  /** 유지한 worktree의 미커밋 파일(티켓 화면에 표시) */
  dirtyFiles: string[];
  pushed: boolean;
};

/** 7.2절: 취소·미머지 티켓의 브랜치는 `preserved`로 보존한다. worktree는 깨끗할 때만 지운다. 브랜치는 지우지 않는다. */
export async function preserveCancelledBranch(
  ctx: GitContext,
  input: PreserveInput,
): Promise<PreserveResult> {
  const { git } = ctx;
  const cwd = input.projectDir;
  const wt = input.worktreePath;
  let removed = false;
  let dirty: string[] = [];
  if (wt && existsSync(wt)) {
    dirty = await dirtyFiles(git, wt);
    if (dirty.length === 0 && !ctx.paused.isHeld(wt)) {
      removed = (await git.run(cwd, ['worktree', 'remove', wt], { allowFailure: true })).code === 0;
    }
  }
  let pushed = false;
  if (input.remote && input.push) {
    const branch = branchNameFor(input.ticketKey);
    pushed =
      (
        await git.run(cwd, ['push', 'origin', `refs/heads/${branch}:refs/heads/${branch}`], {
          allowFailure: true,
        })
      ).code === 0;
  }
  if (ctx.repo && input.ticketId) {
    updateTicketBranch(ctx.repo, input.ticketId, {
      state: 'preserved',
      ...(removed ? { worktreePath: null } : {}),
    });
  }
  return { ok: true, worktreeRemoved: removed, dirtyFiles: dirty, pushed };
}
