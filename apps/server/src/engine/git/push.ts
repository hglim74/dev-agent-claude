import { updateTicketBranch } from '../../db/repos/vcs.js';
import type { GitContext } from './context.js';
import { branchNameFor } from './worktree.js';
import { isAncestor, revParse, worktreeHolding } from './util.js';

// 09 6절(FR-GIT-9): 강제 push 없이 push하고, 실패 원인을 분류한다. 티켓 상태 전이(`push_failed`)는 호출자가 한다.

export type PushFailureKind =
  'timeout' | 'network' | 'auth' | 'non_fast_forward' | 'protected_branch' | 'rejected' | 'unknown';

const FAILURE_LABEL: Record<PushFailureKind, string> = {
  timeout: '네트워크 시간 초과',
  network: '네트워크 오류',
  auth: '인증·권한 오류',
  non_fast_forward: '원격 기본 브랜치가 변경됨(non-fast-forward)',
  protected_branch: '보호 규칙 거부',
  rejected: '원격이 push를 거부함',
  unknown: '알 수 없는 오류',
};

export const pushFailureLabel = (k: PushFailureKind): string => FAILURE_LABEL[k];

/** 6.3절 원인 분류(출력 문구 기반) */
export function classifyPushFailure(stderr: string, timedOut = false): PushFailureKind {
  if (timedOut) return 'timeout';
  const t = stderr;
  if (/GH006|GH013|protected branch|protected-branch|branch protection/i.test(t))
    return 'protected_branch';
  if (
    /non-fast-forward|fetch first|\(fetch first\)|tip of your current branch is behind/i.test(t)
  ) {
    return 'non_fast_forward';
  }
  if (
    /Authentication failed|Permission denied|could not read Username|terminal prompts disabled|403|access denied|publickey/i.test(
      t,
    )
  ) {
    return 'auth';
  }
  if (
    /Could not resolve host|unable to access|Connection (timed out|refused|reset)|Network is unreachable|early EOF|RPC failed|503|502|504/i.test(
      t,
    )
  ) {
    return 'network';
  }
  if (/\[remote rejected\]|rejected|pre-receive hook declined|hook declined/i.test(t))
    return 'rejected';
  return 'unknown';
}

export type PushResult =
  | { ok: true; pushed: boolean; skipped?: 'no_remote' | 'already_on_remote' }
  | { ok: false; kind: PushFailureKind; message: string };

async function remoteHeads(
  ctx: GitContext,
  cwd: string,
  refs: string[],
): Promise<Map<string, string> | null> {
  const r = await ctx.git.run(cwd, ['ls-remote', 'origin', ...refs], { allowFailure: true });
  if (r.code !== 0) return null;
  const m = new Map<string, string>();
  for (const line of r.stdout.split('\n')) {
    const [sha, ref] = line.split('\t');
    if (sha && ref) m.set(ref, sha);
  }
  return m;
}

export interface PushTicketBranchInput {
  /** 원격 있음 여부 */
  remote: boolean;
  cwd: string;
  ticketKey: string;
  ticketId?: string;
}

/** 6.1절: 요청 티켓 브랜치 push(백업). 실패해도 티켓을 멈추지 않는다 — 호출자는 경고 코멘트만 남긴다. */
export async function pushTicketBranch(
  ctx: GitContext,
  input: PushTicketBranchInput,
): Promise<PushResult> {
  if (!input.remote) return { ok: true, pushed: false, skipped: 'no_remote' };
  const branch = branchNameFor(input.ticketKey);
  const r = await ctx.git.run(
    input.cwd,
    ['push', 'origin', `refs/heads/${branch}:refs/heads/${branch}`],
    {
      allowFailure: true,
    },
  );
  if (r.code !== 0) {
    const kind = classifyPushFailure(r.stderr, r.timedOut);
    return { ok: false, kind, message: `push 실패: ${pushFailureLabel(kind)}` };
  }
  if (ctx.repo && input.ticketId)
    updateTicketBranch(ctx.repo, input.ticketId, { pushedAt: ctx.repo.clock.now() });
  return { ok: true, pushed: true };
}

export interface PushDefaultInput {
  /** 프로젝트 폴더(공용 Git 폴더) */
  cwd: string;
  defaultBranch: string;
  remote: boolean;
  mergeSha: string;
  /** 릴리즈: `v<버전>` 태그를 원자적으로 함께 push */
  tag?: string;
  ticketId?: string;
}

/** 6.2절: `<기본>`(과 릴리즈 태그) push. push 직전 `ls-remote`로 이미 올라갔으면 다시 push하지 않는다. */
export async function pushDefaultBranch(
  ctx: GitContext,
  input: PushDefaultInput,
): Promise<PushResult> {
  if (!input.remote) return { ok: true, pushed: false, skipped: 'no_remote' };
  const headRef = `refs/heads/${input.defaultBranch}`;
  const refs = [
    headRef,
    ...(input.tag ? [`refs/tags/${input.tag}`, `refs/tags/${input.tag}^{}`] : []),
  ];
  const heads = await remoteHeads(ctx, input.cwd, refs);
  if (heads) {
    const branchDone = heads.get(headRef) === input.mergeSha;
    const tagDone =
      !input.tag ||
      heads.get(`refs/tags/${input.tag}^{}`) === input.mergeSha ||
      heads.get(`refs/tags/${input.tag}`) === input.mergeSha;
    if (branchDone && tagDone) {
      markPushed(ctx, input);
      return { ok: true, pushed: false, skipped: 'already_on_remote' };
    }
  }
  const args = input.tag
    ? ['push', '--atomic', 'origin', headRef, `refs/tags/${input.tag}`]
    : ['push', 'origin', headRef];
  const r = await ctx.git.run(input.cwd, args, { allowFailure: true });
  if (r.code !== 0) {
    const kind = classifyPushFailure(r.stderr, r.timedOut);
    return { ok: false, kind, message: `push 실패: ${pushFailureLabel(kind)}` };
  }
  markPushed(ctx, input);
  return { ok: true, pushed: true };
}

function markPushed(ctx: GitContext, input: PushDefaultInput): void {
  if (!ctx.repo) return;
  const now = ctx.repo.clock.now();
  if (input.ticketId) updateTicketBranch(ctx.repo, input.ticketId, { pushedAt: now });
}

export type RewindResult =
  | { ok: true; restoredTo: string }
  | {
      ok: false;
      reason: 'tip_mismatch' | 'not_ancestor' | 'no_parent' | 'fetch_failed' | 'git_error';
      message: string;
    };

/**
 * 6.3절 "다시 머지": 로컬 `<기본>`의 끝이 이번 `M`이고 `M^1`이 `origin/<기본>`의 조상일 때만 `M^1`로 되돌린다.
 * checkout된 곳은 `reset --keep`, 아니면 해시를 지정한 `update-ref`. 티켓 브랜치가 남아 있으므로 변경은 잃지 않는다.
 */
export async function rewindLocalDefault(
  ctx: GitContext,
  input: {
    cwd: string;
    defaultBranch: string;
    mergeSha: string;
    remote: boolean;
    projectId: string;
  },
): Promise<RewindResult> {
  const { git } = ctx;
  const ref = `refs/heads/${input.defaultBranch}`;
  if (input.remote) {
    const f = await git.run(input.cwd, ['fetch', 'origin'], { allowFailure: true });
    if (f.code !== 0)
      return {
        ok: false,
        reason: 'fetch_failed',
        message: `git fetch 실패: ${f.stderr.trim().slice(0, 300)}`,
      };
  }
  return ctx.mutex.run(input.projectId, async (): Promise<RewindResult> => {
    const tip = await revParse(git, input.cwd, ref);
    if (tip !== input.mergeSha) {
      return {
        ok: false,
        reason: 'tip_mismatch',
        message: '로컬 기본 브랜치의 끝이 이번 머지 commit이 아닙니다. 수동 정리가 필요합니다.',
      };
    }
    const parent = await revParse(git, input.cwd, `${input.mergeSha}^1`);
    if (!parent)
      return {
        ok: false,
        reason: 'no_parent',
        message: '머지 commit의 첫 번째 부모를 찾을 수 없습니다.',
      };
    if (input.remote) {
      const remoteTip = await revParse(
        git,
        input.cwd,
        `refs/remotes/origin/${input.defaultBranch}`,
      );
      if (!remoteTip || !(await isAncestor(git, input.cwd, parent, remoteTip))) {
        return {
          ok: false,
          reason: 'not_ancestor',
          message: '머지 전 commit이 원격 기본 브랜치의 조상이 아닙니다. 수동 정리가 필요합니다.',
        };
      }
    }
    const holder = await worktreeHolding(git, input.cwd, input.defaultBranch);
    const r = holder
      ? await git.run(holder, ['reset', '--keep', parent], { allowFailure: true })
      : await git.run(input.cwd, ['update-ref', ref, parent, input.mergeSha], {
          allowFailure: true,
        });
    if (r.code !== 0)
      return { ok: false, reason: 'git_error', message: r.stderr.trim().slice(0, 300) };
    return { ok: true, restoredTo: parent };
  });
}
