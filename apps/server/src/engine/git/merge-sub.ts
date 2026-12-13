import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { GitError } from '../../adapters/git/index.js';
import { recordCommit, updateTicketBranch } from '../../db/repos/vcs.js';
import type { GitContext } from './context.js';
import { subjectOf } from './commit-message.js';
import { branchNameFor } from './worktree.js';
import { abortMergeAndRestore, cleanCheckArtifacts, type CheckOutcome } from './merge.js';
import { ALWAYS_EXCLUDED, isSecretPath } from './commit.js';
import { dirtyFiles, operationInProgress, out, revParse } from './util.js';

// 09 4.3절·19 4.3절(FR-GIT-5, FR-SCH-5): 하위 티켓 브랜치를 상위 브랜치에 직렬로 합치고 재검증한다.
// 상위 worktree의 detached HEAD에서 `--no-ff` 머지를 만들고, 검증이 끝난 뒤에야 상위 ref를 옮기므로
// 실패는 모두 되돌릴 수 있다. 충돌·검증 실패의 해결 run 등록(5.3절)과 DB 전이는 호출자가 결과를 보고 한다.

export const MAX_PARENT_RETRIES = 3;

export interface MergeSubInput {
  projectId: string;
  projectDir: string;
  /** 상위 티켓의 worktree */
  parentWorktree: string;
  parentKey: string;
  parentId?: string;
  childKey: string;
  childId?: string;
  /** `buildCommitMessage({kind:'merge_sub'})` — 마지막 줄에 `Ticket: <하위 키>` trailer가 있어야 복구가 동작한다 */
  message: string;
  /** 분기 후 상위가 바뀌었을 때만 `M`에서 실행(`verifyCommand`) */
  runVerify?(worktreePath: string, mergeSha: string): Promise<CheckOutcome>;
  artifactDir?: string;
}

export type MergeSubFailure =
  | 'paused'
  | 'precondition' // 상위 worktree가 깨끗하지 않거나 HEAD가 상위 브랜치가 아님
  | 'conflict'
  | 'verify_failed'
  | 'parent_moving' // 3회 연속 상위가 바뀜
  | 'git_error';

export type MergeSubResult =
  | {
      ok: true;
      mergeSha: string;
      /** 머지 직전 상위 HEAD */
      baseSha: string;
      /** 서버 재기동 뒤 이미 만들어진 머지 commit을 이어받았다(ERR-PAR-3) */
      resumed: boolean;
      verified: boolean;
    }
  | {
      ok: false;
      reason: MergeSubFailure;
      message: string;
      files?: string[];
      logTail?: string;
    };

/** 상위 브랜치에 `Ticket: <하위 키>` 머지 commit이 이미 있는가(ERR-PAR-3 복구 판정). */
export async function findSubMergeCommit(
  ctx: GitContext,
  cwd: string,
  parentKey: string,
  childKey: string,
): Promise<{ sha: string; parent: string } | null> {
  const r = await ctx.git.run(
    cwd,
    [
      'log',
      '-n',
      '200',
      '--merges',
      `--grep=^Ticket: ${childKey}$`,
      '--format=%H%x00%P%x00%B%x01',
      `refs/heads/${branchNameFor(parentKey)}`,
    ],
    { allowFailure: true },
  );
  if (r.code !== 0) return null;
  for (const rec of r.stdout.split('\x01')) {
    const [sha, parents, body] = rec.replace(/^\n/, '').split('\0');
    if (!sha || !parents || !body) continue;
    if (!body.split('\n').some((l) => l.trim() === `Ticket: ${childKey}`)) continue;
    return { sha, parent: parents.split(' ')[0] ?? '' };
  }
  return null;
}

function record(ctx: GitContext, input: MergeSubInput, sha: string): void {
  if (!ctx.repo) return;
  recordCommit(ctx.repo, {
    projectId: input.projectId,
    sha,
    ticketId: input.childId ?? null,
    runId: null,
    linkSource: 'server',
    origin: 'server',
    isMerge: 1,
    onDefaultBranch: 0,
    subject: subjectOf(input.message),
    committedAt: ctx.repo.clock.now(),
  });
  if (input.childId) {
    updateTicketBranch(ctx.repo, input.childId, { mergeCommitSha: sha, state: 'merged' });
  }
  if (input.parentId) updateTicketBranch(ctx.repo, input.parentId, { headCommit: sha });
}

export async function mergeSubIntoParent(
  ctx: GitContext,
  input: MergeSubInput,
): Promise<MergeSubResult> {
  const { git } = ctx;
  const wt = input.parentWorktree;
  const parentBranch = branchNameFor(input.parentKey);
  const childBranch = branchNameFor(input.childKey);
  const parentRef = `refs/heads/${parentBranch}`;
  if (ctx.paused.isHeld(wt)) {
    return {
      ok: false,
      reason: 'paused',
      message: '일시정지·대기 중인 worktree라 머지하지 않습니다(09 4.2절).',
    };
  }
  try {
    // 중단 복구(4.3절): 이미 머지 commit이 있으면 5단계부터, 없으면 상위 worktree를 되돌리고 1단계부터.
    if ((await operationInProgress(git, wt, existsSync)) === 'MERGE_HEAD') {
      await abortMergeAndRestore(ctx, wt, input.parentKey);
    }
    const head = await git.run(wt, ['symbolic-ref', '--quiet', '--short', 'HEAD'], {
      allowFailure: true,
    });
    if (head.code !== 0 && existsSync(wt)) {
      // 머지 도중 종료되어 detached 상태로 남은 경우만 복귀시킨다.
      const tidy = (await dirtyFiles(git, wt)).length === 0;
      if (tidy) await git.run(wt, ['switch', '-q', parentBranch], { allowFailure: true });
    }
    const done = await findSubMergeCommit(ctx, input.projectDir, input.parentKey, input.childKey);
    if (done) {
      const cur = await git.run(wt, ['symbolic-ref', '--quiet', '--short', 'HEAD'], {
        allowFailure: true,
      });
      if (cur.code !== 0) await git.run(wt, ['switch', '-q', parentBranch], { allowFailure: true });
      record(ctx, input, done.sha);
      return {
        ok: true,
        mergeSha: done.sha,
        baseSha: done.parent,
        resumed: true,
        verified: true,
      };
    }

    // 1단계
    const h = await git.run(wt, ['symbolic-ref', '--quiet', '--short', 'HEAD'], {
      allowFailure: true,
    });
    if (h.code !== 0 || h.stdout.trim() !== parentBranch) {
      return {
        ok: false,
        reason: 'precondition',
        message: `상위 worktree의 HEAD가 '${parentBranch}'가 아닙니다.`,
      };
    }
    const dirty = await dirtyFiles(git, wt);
    if (dirty.length > 0) {
      return {
        ok: false,
        reason: 'precondition',
        message: '상위 worktree에 미커밋·미추적 파일이 있어 머지하지 않습니다.',
        files: dirty,
      };
    }

    for (let attempt = 1; attempt <= MAX_PARENT_RETRIES; attempt++) {
      const P = await revParse(git, input.projectDir, parentRef);
      if (!P) {
        return {
          ok: false,
          reason: 'git_error',
          message: `상위 브랜치 '${parentBranch}'가 없습니다.`,
        };
      }
      // 2단계
      await git.run(wt, ['switch', '-q', '--detach', P]);
      const gitDir = path.resolve(wt, await out(git, wt, ['rev-parse', '--git-dir']));
      const msgFile = path.join(gitDir, 'DEVSERVER_MERGE_MSG');
      writeFileSync(msgFile, input.message);
      let merge;
      try {
        merge = await git.run(wt, ['merge', '--no-ff', '-F', msgFile, childBranch], {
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
        await abortMergeAndRestore(ctx, wt, input.parentKey);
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
      // 3단계: 분기 후 상위가 바뀌었을 때만 재검증한다(같으면 이미 검증한 트리).
      const mb = (
        await git.run(wt, ['merge-base', P, childBranch], { allowFailure: true })
      ).stdout.trim();
      const needsVerify = mb !== P;
      if (needsVerify && input.runVerify) {
        const check = await input.runVerify(wt, M);
        await cleanCheckArtifacts(ctx, wt, input.artifactDir);
        if (!check.ok) {
          await abortMergeAndRestore(ctx, wt, input.parentKey);
          return {
            ok: false,
            reason: 'verify_failed',
            message: '머지 결과의 verifyCommand가 실패했습니다.',
            logTail: check.logTail,
          };
        }
      }
      // 4단계: 상위 ref 이동(프로젝트별 직렬 구간). 그 사이 상위가 바뀌었으면 1단계부터 다시.
      const moved = await ctx.mutex.run(input.projectId, async () => {
        const cur = await revParse(git, input.projectDir, parentRef);
        if (cur !== P) return false;
        const ur = await git.run(input.projectDir, ['update-ref', parentRef, M, P], {
          allowFailure: true,
        });
        return ur.code === 0;
      });
      if (!moved) {
        await abortMergeAndRestore(ctx, wt, input.parentKey);
        continue;
      }
      await git.run(wt, ['switch', '-q', parentBranch]);
      record(ctx, input, M);
      return { ok: true, mergeSha: M, baseSha: P, resumed: false, verified: needsVerify };
    }
    await abortMergeAndRestore(ctx, wt, input.parentKey);
    return {
      ok: false,
      reason: 'parent_moving',
      message: '상위 브랜치가 계속 변경되어 머지를 멈췄습니다.',
    };
  } catch (e) {
    await abortMergeAndRestore(ctx, wt, input.parentKey).catch(() => {});
    if (e instanceof GitError) return { ok: false, reason: 'git_error', message: e.message };
    throw e;
  }
}

/**
 * 5.3절 3번: 해결 run 직전에 해결 티켓의 worktree에서 `git merge --no-ff --no-commit <대상>`을 실행한다.
 * 이미 `MERGE_HEAD`가 있으면(이어하기·재시도·일시정지 재개) 다시 실행하지 않는다.
 * 충돌 표시가 남은 상태가 정상이므로 종료 코드가 1이어도 충돌 파일을 모아 성공으로 돌려 준다.
 */
export async function prepareResolveMerge(
  ctx: GitContext,
  input: { worktreePath: string; targetKey: string },
): Promise<
  { ok: true; started: boolean; conflictFiles: string[] } | { ok: false; message: string }
> {
  const { git } = ctx;
  const wt = input.worktreePath;
  try {
    if ((await operationInProgress(git, wt, existsSync)) === 'MERGE_HEAD') {
      return { ok: true, started: false, conflictFiles: await unresolvedPaths(ctx, wt) };
    }
    const r = await git.run(
      wt,
      ['merge', '--no-ff', '--no-commit', branchNameFor(input.targetKey)],
      { allowFailure: true },
    );
    const conflicts = await unresolvedPaths(ctx, wt);
    if (r.code !== 0 && conflicts.length === 0) {
      await git.run(wt, ['merge', '--abort'], { allowFailure: true });
      return {
        ok: false,
        message: `머지 준비 실패: ${`${r.stderr}\n${r.stdout}`.trim().slice(0, 300)}`,
      };
    }
    return { ok: true, started: true, conflictFiles: conflicts };
  } catch (e) {
    if (e instanceof GitError) return { ok: false, message: e.message };
    throw e;
  }
}

/** 미해결 경로(`git ls-files -u`). */
export async function unresolvedPaths(ctx: GitContext, cwd: string): Promise<string[]> {
  const r = await ctx.git.run(cwd, ['ls-files', '-u', '-z'], { allowFailure: true });
  const set = new Set<string>();
  for (const rec of r.stdout.split('\0').filter(Boolean)) {
    const tab = rec.indexOf('\t');
    if (tab >= 0) set.add(rec.slice(tab + 1));
  }
  return [...set];
}

/** 5.3절 4번: 미해결 경로가 없고 `git diff --check`에 충돌 표시가 없는가. */
export async function conflictsResolved(
  ctx: GitContext,
  cwd: string,
): Promise<{ ok: true } | { ok: false; message: string }> {
  // 충돌 경로의 작업 트리 파일에 표시가 남았는지 먼저 본다(index는 건드리지 않아 재시도가 깨끗하다).
  const pending = (await unresolvedPaths(ctx, cwd)).filter(
    (p) => !ALWAYS_EXCLUDED.some((e) => e === p) && !isSecretPath(p),
  );
  const marked = pending.filter((rel) => {
    try {
      return /^(<{7}|>{7})( |$)/m.test(readFileSync(path.join(cwd, rel), 'utf8'));
    } catch {
      return false;
    }
  });
  if (marked.length > 0) {
    return { ok: false, message: `충돌 표시가 남아 있습니다: ${marked.join(', ')}` };
  }
  // 표시가 없는 충돌 경로만 index에 올린다. 나머지 변경과 제외 대상 판정은 commit 단계가 한다(SEC-26).
  if (pending.length > 0) {
    await ctx.git.run(cwd, ['add', '--pathspec-from-file=-', '--pathspec-file-nul'], {
      input: pending.join('\0') + '\0',
      env: { GIT_LITERAL_PATHSPECS: '1' },
      allowFailure: true,
    });
  }
  const left = await unresolvedPaths(ctx, cwd);
  if (left.length > 0) return { ok: false, message: `미해결 경로: ${left.join(', ')}` };
  return { ok: true };
}
