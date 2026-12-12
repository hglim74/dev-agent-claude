import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { GitError } from '../../adapters/git/index.js';
import { recordCommit, updateTicketBranch } from '../../db/repos/vcs.js';
import type { GitContext } from './context.js';
import { subjectOf } from './commit-message.js';
import { branchNameFor, fastForwardLocal } from './worktree.js';
import {
  dirtyFiles,
  isAncestor,
  operationInProgress,
  out,
  revParse,
  worktreeHolding,
} from './util.js';

// 09 5절(FR-GIT-6·7·8·10·16): 머지 전 조건, `<기본>`의 외부 변경 판정, 티켓 worktree의 detached HEAD에서 `--no-ff` 머지.
// 충돌·시험 실패의 해결 티켓 생성(5.3절)과 DB 상태 전이(T-C-06 등)는 호출자(실행기)가 결과를 보고 한다.

export const MAX_BASE_RETRIES = 3;

export type PreconditionCode = 'MC-4' | 'MC-5' | 'MC-6' | 'MC-7';

export type PreconditionResult =
  | { ok: true; /** MC-7: 원격에서 가져온(외부) commit 해시 목록 */ externalCommits: string[] }
  | { ok: false; code: PreconditionCode; message: string; files?: string[] };

export interface PreconditionInput {
  worktreePath: string;
  ticketKey: string;
  remote: boolean;
  /** 릴리즈: 이 태그 commit이 HEAD에 포함되어야 한다(MC-5) */
  releaseTagCommit?: string;
}

/** MC-4~7(Git 상태로 판정되는 조건). MC-1~3은 DB 상태라 호출자가 먼저 확인한다. */
export async function checkMergePreconditions(
  ctx: GitContext,
  input: PreconditionInput,
): Promise<PreconditionResult> {
  const { git } = ctx;
  const wt = input.worktreePath;
  const branch = branchNameFor(input.ticketKey);
  // MC-5
  const op = await operationInProgress(git, wt, existsSync);
  if (op)
    return { ok: false, code: 'MC-5', message: `worktree에 진행 중인 작업(${op})이 있습니다.` };
  const head = await git.run(wt, ['symbolic-ref', '--quiet', '--short', 'HEAD'], {
    allowFailure: true,
  });
  if (head.code !== 0 || head.stdout.trim() !== branch) {
    return { ok: false, code: 'MC-5', message: `worktree의 HEAD가 ${branch}가 아닙니다.` };
  }
  if (input.releaseTagCommit) {
    const inc = await isAncestor(git, wt, input.releaseTagCommit, 'HEAD');
    if (!inc)
      return {
        ok: false,
        code: 'MC-5',
        message: '릴리즈 브랜치가 태그 commit을 포함하지 않습니다.',
      };
  }
  // MC-4
  const dirty = await dirtyFiles(git, wt);
  if (dirty.length > 0) {
    return {
      ok: false,
      code: 'MC-4',
      message: 'worktree에 커밋되지 않은 변경이 있습니다.',
      files: dirty,
    };
  }
  const externalCommits: string[] = [];
  if (input.remote) {
    // MC-6
    const f = await git.run(wt, ['fetch', 'origin'], { allowFailure: true });
    if (f.code !== 0) {
      return {
        ok: false,
        code: 'MC-6',
        message: `git fetch 실패: ${f.stderr.trim().slice(0, 300)}`,
      };
    }
    // MC-7
    const remoteTip = await revParse(git, wt, `refs/remotes/origin/${branch}`);
    const localTip = await revParse(git, wt, 'HEAD');
    if (remoteTip && localTip && remoteTip !== localTip) {
      if (await isAncestor(git, wt, remoteTip, localTip)) {
        /* 원격이 뒤처짐: 문제 없음 */
      } else if (await isAncestor(git, wt, localTip, remoteTip)) {
        const list = await out(git, wt, ['rev-list', `${localTip}..${remoteTip}`]);
        externalCommits.push(...list.split('\n').filter(Boolean));
        const ff = await git.run(wt, ['merge', '--ff-only', remoteTip], { allowFailure: true });
        if (ff.code !== 0) {
          return {
            ok: false,
            code: 'MC-7',
            message: `원격 티켓 브랜치를 가져오지 못했습니다: ${ff.stderr.trim().slice(0, 300)}`,
          };
        }
      } else {
        return { ok: false, code: 'MC-7', message: '로컬과 원격 티켓 브랜치가 갈라졌습니다.' };
      }
    }
  }
  return { ok: true, externalCommits };
}

// ───────── 5.4절: <기본>의 외부 변경 ─────────

export type DefaultTipFailure =
  | 'external_local_commits' // 로컬에만 있는 commit에 외부 commit 포함
  | 'diverged' // 양쪽에 서로 없는 commit
  | 'history_rewritten' // 마지막 동기화 commit이 origin/<기본>의 조상이 아님
  | 'fetch_failed'
  | 'missing_branch'
  | 'ff_failed';

export type DefaultTipResult =
  | {
      ok: true;
      sha: string;
      fastForwarded: boolean;
      /** 원격에서 가져온 commit(외부) */ incoming: string[];
    }
  | { ok: false; reason: DefaultTipFailure; message: string; commits?: string[] };

export interface DefaultTipInput {
  projectDir: string;
  defaultBranch: string;
  remote: boolean;
  /** 로컬에만 있는 commit이 서버·AI가 만든 것인가(`git_commits.origin`) */
  isServerCommit(sha: string): boolean;
  /** 마지막으로 동기화한 `<기본>` commit(있으면 이력 재작성 판정) */
  lastSyncedSha?: string | null;
  /** 이미 fetch했으면 건너뛴다 */
  skipFetch?: boolean;
}

export async function resolveDefaultTip(
  ctx: GitContext,
  input: DefaultTipInput,
): Promise<DefaultTipResult> {
  const { git } = ctx;
  const cwd = input.projectDir;
  const db = input.defaultBranch;
  if (input.remote && !input.skipFetch) {
    const f = await git.run(cwd, ['fetch', 'origin'], { allowFailure: true });
    if (f.code !== 0)
      return {
        ok: false,
        reason: 'fetch_failed',
        message: `git fetch 실패: ${f.stderr.trim().slice(0, 300)}`,
      };
  }
  const local = await revParse(git, cwd, `refs/heads/${db}`);
  const remoteSha = input.remote ? await revParse(git, cwd, `refs/remotes/origin/${db}`) : null;
  if (!local) {
    if (remoteSha) return { ok: true, sha: remoteSha, fastForwarded: false, incoming: [] };
    return { ok: false, reason: 'missing_branch', message: `기본 브랜치 ${db}가 없습니다.` };
  }
  if (!remoteSha || local === remoteSha)
    return { ok: true, sha: local, fastForwarded: false, incoming: [] };
  if (input.lastSyncedSha && !(await isAncestor(git, cwd, input.lastSyncedSha, remoteSha))) {
    return {
      ok: false,
      reason: 'history_rewritten',
      message: '원격 기본 브랜치의 이력이 다시 쓰여졌습니다. spec 색인 재구성이 필요합니다.',
    };
  }
  if (await isAncestor(git, cwd, local, remoteSha)) {
    const incoming = (await out(git, cwd, ['rev-list', `${local}..${remoteSha}`]))
      .split('\n')
      .filter(Boolean);
    const ok = await fastForwardLocal(git, cwd, db, local, remoteSha);
    if (!ok) {
      return {
        ok: false,
        reason: 'ff_failed',
        message: `로컬 ${db}를 fast-forward하지 못했습니다(겹치는 미커밋 변경 등).`,
      };
    }
    return { ok: true, sha: remoteSha, fastForwarded: true, incoming };
  }
  if (await isAncestor(git, cwd, remoteSha, local)) {
    const only = (await out(git, cwd, ['rev-list', `${remoteSha}..${local}`]))
      .split('\n')
      .filter(Boolean);
    const external = only.filter((s) => !input.isServerCommit(s));
    if (external.length > 0) {
      return {
        ok: false,
        reason: 'external_local_commits',
        message:
          '로컬 기본 브랜치에 공개되지 않은 외부 commit이 있습니다. 직접 push한 뒤 재시도하세요.',
        commits: external,
      };
    }
    return { ok: true, sha: local, fastForwarded: false, incoming: [] };
  }
  return {
    ok: false,
    reason: 'diverged',
    message: '로컬과 원격의 기본 브랜치가 갈라졌습니다. 서버는 병합·재작성하지 않습니다.',
  };
}

// ───────── 5.2절: 직접 머지 ─────────

export interface CheckOutcome {
  ok: boolean;
  /** 명령이 없어 건너뜀 */
  skipped?: boolean;
  /** 실패 시 로그 끝 200줄 */
  logTail?: string;
}

export interface MergeInput {
  projectId: string;
  projectDir: string;
  worktreePath: string;
  ticketKey: string;
  ticketId?: string;
  defaultBranch: string;
  remote: boolean;
  /** 머지 commit 메시지(`buildCommitMessage({kind:'merge_default'})`) */
  message: string;
  isServerCommit(sha: string): boolean;
  lastSyncedSha?: string | null;
  /** `testCommand`·`buildCommand`를 머지 결과(detached HEAD)에서 실행한다. 릴리즈는 생략(`undefined`). */
  runChecks?(worktreePath: string, mergeSha: string): Promise<CheckOutcome>;
  /** 5절 6단계: 명령 부산물(patch·미추적 파일)을 옮길 폴더. 없으면 부산물을 버리고 되돌린다. */
  artifactDir?: string;
  /** MC-7이 가져온 외부 commit 등 코멘트용 */
  externalCommits?: string[];
}

export type MergeFailure =
  | 'paused'
  | 'precondition'
  | 'default_tip' // 5.4절 판정 실패(detail에 사유)
  | 'conflict'
  | 'verify_failed'
  | 'base_moving' // 3회 연속 <기본>이 바뀜
  | 'default_checkout_busy' // <기본>이 checkout된 폴더가 merge 중이거나 겹치는 미커밋 변경
  | 'git_error';

export type MergeResult =
  | {
      ok: true;
      mergeSha: string;
      baseSha: string;
      /** M이 D와 같음(티켓 브랜치의 변경이 이미 <기본>에 있음) */
      noChanges: boolean;
      attempts: number;
      incoming: string[];
    }
  | {
      ok: false;
      reason: MergeFailure;
      message: string;
      /** conflict: 충돌 파일, precondition: 변경 파일 */
      files?: string[];
      /** verify_failed: 로그 끝 200줄 */
      logTail?: string;
      commits?: string[];
      detail?: string;
    };

/** 5.2절 끝: 머지를 한 worktree를 되돌린다(진행 중이면 abort 후 티켓 브랜치로 복귀). */
export async function abortMergeAndRestore(
  ctx: GitContext,
  worktreePath: string,
  ticketKey: string,
): Promise<void> {
  const { git } = ctx;
  if ((await operationInProgress(git, worktreePath, existsSync)) === 'MERGE_HEAD') {
    await git.run(worktreePath, ['merge', '--abort'], { allowFailure: true });
  }
  await git.run(worktreePath, ['switch', '-q', branchNameFor(ticketKey)], { allowFailure: true });
}

/** 5절 6단계: 명령이 바꾼 추적 파일은 patch로 저장 후 복원, 새로 만든 미추적 파일은 로그 폴더로 옮긴다. */
export async function cleanCheckArtifacts(
  ctx: GitContext,
  worktreePath: string,
  artifactDir?: string,
): Promise<{ patched: boolean; moved: string[] }> {
  const { git } = ctx;
  let patched = false;
  const moved: string[] = [];
  const diff = await git.run(worktreePath, ['diff', '--binary', 'HEAD'], { allowFailure: true });
  if (diff.code === 0 && diff.stdout !== '') {
    if (artifactDir) {
      mkdirSync(artifactDir, { recursive: true });
      writeFileSync(path.join(artifactDir, 'check-artifacts.patch'), diff.stdout);
    }
    patched = true;
    await git.run(worktreePath, ['restore', '--source=HEAD', '--staged', '--worktree', '--', '.']);
  }
  const untracked = await git.run(
    worktreePath,
    ['ls-files', '--others', '--exclude-standard', '-z'],
    {
      allowFailure: true,
    },
  );
  for (const rel of untracked.stdout.split('\0').filter(Boolean)) {
    const src = path.join(worktreePath, rel);
    if (artifactDir) {
      const dst = path.join(artifactDir, 'untracked', rel);
      mkdirSync(path.dirname(dst), { recursive: true });
      try {
        renameSync(src, dst);
      } catch {
        rmSync(src, { force: true });
      }
    } else {
      rmSync(src, { force: true });
    }
    moved.push(rel);
  }
  return { patched, moved };
}

/**
 * 5.2절 1~9단계 중 1~7단계(머지 commit 생성·검증·`<기본>` 이동). push(8)·정리(9)는 호출자가 이어서 부른다.
 * 7단계 성공 전까지는 `<기본>`을 바꾸지 않으므로 실패는 모두 되돌릴 수 있다.
 */
export async function mergeTicketIntoDefault(
  ctx: GitContext,
  input: MergeInput,
): Promise<MergeResult> {
  const { git } = ctx;
  const wt = input.worktreePath;
  const branch = branchNameFor(input.ticketKey);
  if (ctx.paused.isHeld(wt)) {
    return {
      ok: false,
      reason: 'paused',
      message: '일시정지·대기 중인 worktree라 머지하지 않습니다(09 4.2절).',
    };
  }
  // 1단계
  const pre = await checkMergePreconditions(ctx, {
    worktreePath: wt,
    ticketKey: input.ticketKey,
    remote: input.remote,
  });
  if (!pre.ok) {
    return {
      ok: false,
      reason: 'precondition',
      message: `${pre.code}: ${pre.message}`,
      files: pre.files,
      detail: pre.code,
    };
  }
  try {
    for (let attempt = 1; attempt <= MAX_BASE_RETRIES; attempt++) {
      // 2단계: 선행 머지가 있었으면 매번 최신 기준을 다시 읽는다(5.0절).
      const tip = await resolveDefaultTip(ctx, {
        projectDir: input.projectDir,
        defaultBranch: input.defaultBranch,
        remote: input.remote,
        isServerCommit: input.isServerCommit,
        lastSyncedSha: input.lastSyncedSha,
        skipFetch: attempt === 1,
      });
      if (!tip.ok) {
        return {
          ok: false,
          reason: 'default_tip',
          message: tip.message,
          commits: tip.commits,
          detail: tip.reason,
        };
      }
      const D = tip.sha;
      // 3단계
      await git.run(wt, ['switch', '-q', '--detach', D]);
      // 4단계
      const gitDir = path.resolve(wt, await out(git, wt, ['rev-parse', '--git-dir']));
      const msgFile = path.join(gitDir, 'DEVSERVER_MERGE_MSG');
      writeFileSync(msgFile, input.message);
      let merge;
      try {
        merge = await git.run(wt, ['merge', '--no-ff', '-F', msgFile, branch], {
          allowFailure: true,
        });
      } finally {
        rmSync(msgFile, { force: true });
      }
      if (merge.code !== 0) {
        const files = (
          await git.run(wt, ['diff', '--name-only', '--diff-filter=U'], { allowFailure: true })
        ).stdout
          .split('\n')
          .filter(Boolean);
        await abortMergeAndRestore(ctx, wt, input.ticketKey);
        if (files.length > 0) {
          return {
            ok: false,
            reason: 'conflict',
            message: `머지 충돌: ${files.length}개 파일`,
            files,
          };
        }
        return {
          ok: false,
          reason: 'git_error',
          message: `머지 실패: ${`${merge.stderr}\n${merge.stdout}`.trim().slice(0, 500)}`,
        };
      }
      const M = await out(git, wt, ['rev-parse', 'HEAD']);
      const noChanges = M === D;
      // 5·6단계
      if (input.runChecks && !noChanges) {
        const check = await input.runChecks(wt, M);
        await cleanCheckArtifacts(ctx, wt, input.artifactDir);
        if (!check.ok) {
          await abortMergeAndRestore(ctx, wt, input.ticketKey);
          return {
            ok: false,
            reason: 'verify_failed',
            message: '머지 결과의 시험·빌드가 실패했습니다.',
            logTail: check.logTail,
          };
        }
      }
      // 7단계: <기본> 이동(프로젝트별 직렬 구간)
      const moved = await ctx.mutex.run(
        input.projectId,
        async (): Promise<'moved' | 'changed' | MergeResult> => {
          const cur = await revParse(git, input.projectDir, `refs/heads/${input.defaultBranch}`);
          if (cur !== null && cur !== D) return 'changed';
          if (noChanges) return 'moved';
          const holder = await worktreeHolding(git, input.projectDir, input.defaultBranch);
          if (holder) {
            if ((await operationInProgress(git, holder, existsSync)) !== null) {
              return {
                ok: false,
                reason: 'default_checkout_busy',
                message: '프로젝트 폴더에 진행 중인 merge·rebase가 있어 머지하지 않습니다.',
              };
            }
            const ff = await git.run(holder, ['merge', '--ff-only', M], { allowFailure: true });
            if (ff.code !== 0) {
              return {
                ok: false,
                reason: 'default_checkout_busy',
                message: `프로젝트 폴더의 미커밋 변경이 머지와 겹칩니다: ${ff.stderr.trim().slice(0, 300)}`,
              };
            }
          } else {
            const ur = await git.run(
              input.projectDir,
              ['update-ref', `refs/heads/${input.defaultBranch}`, M, ...(cur ? [cur] : [])],
              { allowFailure: true },
            );
            if (ur.code !== 0) return 'changed';
          }
          return 'moved';
        },
      );
      if (moved === 'changed') {
        await abortMergeAndRestore(ctx, wt, input.ticketKey);
        continue;
      }
      if (moved !== 'moved') {
        await abortMergeAndRestore(ctx, wt, input.ticketKey);
        return moved;
      }
      await git.run(wt, ['switch', '-q', branch]);
      recordMerge(ctx, input, M);
      return {
        ok: true,
        mergeSha: M,
        baseSha: D,
        noChanges,
        attempts: attempt,
        incoming: tip.incoming,
      };
    }
    await abortMergeAndRestore(ctx, wt, input.ticketKey);
    return {
      ok: false,
      reason: 'base_moving',
      message: '기본 브랜치가 계속 변경되어 머지를 멈췄습니다.',
    };
  } catch (e) {
    await abortMergeAndRestore(ctx, wt, input.ticketKey).catch(() => {});
    if (e instanceof GitError) return { ok: false, reason: 'git_error', message: e.message };
    throw e;
  }
}

function recordMerge(ctx: GitContext, input: MergeInput, sha: string): void {
  if (!ctx.repo) return;
  recordCommit(ctx.repo, {
    projectId: input.projectId,
    sha,
    ticketId: input.ticketId ?? null,
    runId: null,
    linkSource: 'server',
    origin: 'server',
    isMerge: 1,
    onDefaultBranch: 1,
    subject: subjectOf(input.message),
    committedAt: ctx.repo.clock.now(),
  });
  if (input.ticketId) {
    updateTicketBranch(ctx.repo, input.ticketId, { mergeCommitSha: sha, state: 'merged' });
  }
}
