import { rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  parseRemoteUrl,
  parseRepoView,
  type GhCli,
  GhError,
  GitError,
} from '../../adapters/git/index.js';
import { recordCommit, updateTicketBranch } from '../../db/repos/vcs.js';
import type { GitContext } from './context.js';
import { subjectOf } from './commit-message.js';
import {
  abortMergeAndRestore,
  checkMergePreconditions,
  cleanCheckArtifacts,
  type CheckOutcome,
} from './merge.js';
import { isAncestor, out, revParse } from './util.js';
import { branchNameFor, fastForwardLocal } from './worktree.js';

// 09 11절(FR-GIT-14, `git.mergeMode=pr`): 보호 브랜치 저장소는 `<기본>`을 직접 push하지 않고 PR로 머지한다.
// `--squash`·`--rebase`·`--admin`·`--delete-branch`는 쓰지 않는다(GhCli가 거부). 검사 대기는 호출자가 60초 뒤로 예약한다.

/** 11절 표: 필수 검사 대기·머지 큐 대기는 24시간이 지나면 T-C-06 */
export const PR_PENDING_LIMIT_MS = 24 * 60 * 60 * 1000;
/** 11절: 검사 대기 중 다시 확인하는 간격 */
export const PR_RECHECK_SECONDS = 60;
/** 11절 표: `BEHIND`면 2단계부터 다시 하되 3회를 넘기면 T-C-06 */
export const MAX_PR_BEHIND_RETRIES = 3;

export interface PrView {
  state: string;
  mergeStateStatus: string | null;
  reviewDecision: string | null;
  checks: 'failed' | 'pending' | 'passed' | 'none';
  headRefOid: string | null;
  mergeCommitOid: string | null;
  url: string | null;
}

/** `gh pr view --json …` 출력을 판정용으로 줄인다. 모르는 모양이면 null */
export function parsePrView(stdout: string): PrView | null {
  let j: Record<string, unknown>;
  try {
    j = JSON.parse(stdout) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (typeof j !== 'object' || j === null) return null;
  const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);
  const rollup = Array.isArray(j['statusCheckRollup']) ? (j['statusCheckRollup'] as unknown[]) : [];
  let failed = false;
  let pending = false;
  for (const raw of rollup) {
    if (typeof raw !== 'object' || raw === null) continue;
    const c = raw as Record<string, unknown>;
    const conclusion = String(c['conclusion'] ?? c['state'] ?? '').toUpperCase();
    const status = String(c['status'] ?? '').toUpperCase();
    if (['FAILURE', 'ERROR', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED'].includes(conclusion))
      failed = true;
    else if (
      conclusion === 'PENDING' ||
      (status !== '' && status !== 'COMPLETED') ||
      (conclusion === '' && status === '')
    )
      pending = true;
  }
  const mc = j['mergeCommit'];
  return {
    state: String(j['state'] ?? '').toUpperCase(),
    mergeStateStatus: str(j['mergeStateStatus'])?.toUpperCase() ?? null,
    reviewDecision: str(j['reviewDecision'])?.toUpperCase() ?? null,
    checks: rollup.length === 0 ? 'none' : failed ? 'failed' : pending ? 'pending' : 'passed',
    headRefOid: str(j['headRefOid']),
    mergeCommitOid:
      typeof mc === 'object' && mc !== null ? str((mc as Record<string, unknown>)['oid']) : null,
    url: str(j['url']),
  };
}

export type PrMergeFailure =
  | 'paused'
  | 'precondition'
  | 'conflict'
  | 'verify_failed'
  | 'git_error'
  | 'gh_error'
  | 'merge_commit_disallowed' // 선형 이력 필수 저장소
  | 'review_required'
  | 'checks_failed'
  | 'pr_closed'
  | 'behind_limit'
  | 'checks_timeout';

export interface PrMergeInput {
  projectId: string;
  projectDir: string;
  worktreePath: string;
  ticketKey: string;
  ticketId: string;
  defaultBranch: string;
  gh: GhCli;
  /** PR 제목이자 머지 제목(`buildCommitMessage({kind:'merge_default'})`의 첫 줄을 포함) */
  title: string;
  /** PR 본문: 티켓키·하위 티켓 목록·검증 결과 */
  body: string;
  /** `gh pr merge --body-file`에 쓸 Ticket trailer 본문 */
  mergeBody: string;
  /** 이전 시도에서 기록한 PR 번호(`ticket_branches.pr_number`) */
  prNumber?: number | null;
  /** 검사 대기를 시작한 시각부터 지금까지(ms). 24시간을 넘으면 T-C-06 */
  waitedMs?: number;
  /** `testCommand`·`buildCommand` 실행. 릴리즈는 생략 */
  runChecks?(worktreePath: string): Promise<CheckOutcome>;
  artifactDir?: string;
  /** MC-1~7 외부 commit 등 코멘트용 */
  externalCommits?: string[];
}

export type PrMergeResult =
  | { status: 'merged'; mergeSha: string; prNumber: number; prUrl: string | null; warning?: string }
  | {
      status: 'pending';
      prNumber: number;
      prUrl: string | null;
      /** `checks`: 필수 검사·머지 큐 대기 */
      reason: 'checks';
      retryAfterSeconds: number;
    }
  | {
      status: 'failed';
      reason: PrMergeFailure;
      message: string;
      prNumber?: number;
      prUrl?: string | null;
      files?: string[];
      logTail?: string;
    };

function prNumberFromUrl(stdout: string): number | null {
  const m = /\/pull\/(\d+)\s*$/m.exec(stdout.trim());
  return m ? Number(m[1]) : null;
}

const VIEW_FIELDS =
  'state,mergeStateStatus,reviewDecision,statusCheckRollup,headRefOid,mergeCommit,url';

async function viewPr(gh: GhCli, cwd: string, number: number): Promise<PrView | null> {
  const r = await gh.run(cwd, ['pr', 'view', String(number), '--json', VIEW_FIELDS], {
    allowFailure: true,
  });
  return r.code === 0 ? parsePrView(r.stdout) : null;
}

/** 11절 전체. 성공·대기·실패를 돌려주며 DB의 PR 번호·머지 commit은 이 함수가 기록한다. */
export async function mergeTicketViaPr(
  ctx: GitContext,
  input: PrMergeInput,
): Promise<PrMergeResult> {
  const { git } = ctx;
  const { gh } = input;
  const wt = input.worktreePath;
  const branch = branchNameFor(input.ticketKey);
  const fail = (
    reason: PrMergeFailure,
    message: string,
    extra: Partial<Extract<PrMergeResult, { status: 'failed' }>> = {},
  ): PrMergeResult => ({ status: 'failed', reason, message, ...extra });

  if (ctx.paused.isHeld(wt)) {
    return fail('paused', '일시정지·대기 중인 worktree라 머지하지 않습니다(09 4.2절).');
  }
  let prNumber = input.prNumber ?? null;

  try {
    // 이전 시도의 PR이 있으면 먼저 상태를 본다: 이미 머지됐거나 닫혔을 수 있다(외부에서 머지 포함, 11절 마지막).
    if (prNumber !== null) {
      const early = await viewPr(gh, wt, prNumber);
      if (early?.state === 'MERGED') return await finishMerged(ctx, input, prNumber, early);
      if (early?.state === 'CLOSED') {
        return fail(
          'pr_closed',
          `PR #${prNumber}이 머지되지 않고 닫혔습니다. "재시도"하면 새 PR을 만듭니다.`,
          {
            prNumber,
            prUrl: early.url,
          },
        );
      }
    }

    // 1단계: MC-4~7
    const pre = await checkMergePreconditions(ctx, {
      worktreePath: wt,
      ticketKey: input.ticketKey,
      remote: true,
    });
    if (!pre.ok) {
      return fail('precondition', `${pre.code}: ${pre.message}`, { files: pre.files });
    }

    // 저장소가 머지 commit을 허용하지 않으면 PR 방식을 쓸 수 없다(squash로 대체하지 않는다).
    const originUrl = (
      await git.run(wt, ['remote', 'get-url', 'origin'], { allowFailure: true })
    ).stdout.trim();
    const ref = parseRemoteUrl(originUrl);
    if (ref) {
      const v = await gh.run(
        wt,
        ['repo', 'view', `${ref.owner}/${ref.repo}`, '--json', 'mergeCommitAllowed'],
        {
          allowFailure: true,
        },
      );
      const view = v.code === 0 ? parseRepoView(v.stdout) : null;
      if (view && !view.mergeCommitAllowed) {
        return fail(
          'merge_commit_disallowed',
          '저장소가 머지 commit을 허용하지 않아(선형 이력 필수) PR 방식을 쓸 수 없습니다. 저장소 설정을 바꾸거나 머지 방식을 직접 머지로 바꾸세요.',
        );
      }
    }

    for (let attempt = 1; attempt <= MAX_PR_BEHIND_RETRIES + 1; attempt++) {
      if (attempt > 1) {
        const f = await git.run(wt, ['fetch', 'origin'], { allowFailure: true });
        if (f.code !== 0)
          return fail('git_error', `git fetch 실패: ${f.stderr.trim().slice(0, 300)}`);
      }
      // 2단계: origin/<기본>이 조상이 아니면 티켓 브랜치로 가져온다.
      const baseRef = `refs/remotes/origin/${input.defaultBranch}`;
      const baseSha = await revParse(git, wt, baseRef);
      let changed = false;
      if (baseSha && !(await isAncestor(git, wt, baseSha, 'HEAD'))) {
        const gitDir = path.resolve(wt, await out(git, wt, ['rev-parse', '--git-dir']));
        const msgFile = path.join(gitDir, 'DEVSERVER_MERGE_MSG');
        writeFileSync(msgFile, `Merge origin/${input.defaultBranch} into ${branch}\n`);
        let m;
        try {
          m = await git.run(wt, ['merge', '--no-ff', '-F', msgFile, baseRef], {
            allowFailure: true,
          });
        } finally {
          rmSync(msgFile, { force: true });
        }
        if (m.code !== 0) {
          const files = (
            await git.run(wt, ['diff', '--name-only', '--diff-filter=U'], { allowFailure: true })
          ).stdout
            .split('\n')
            .filter(Boolean);
          await git.run(wt, ['merge', '--abort'], { allowFailure: true });
          await abortMergeAndRestore(ctx, wt, input.ticketKey);
          return files.length > 0
            ? fail('conflict', `머지 충돌: ${files.length}개 파일`, { files })
            : fail('git_error', `머지 실패: ${`${m.stderr}\n${m.stdout}`.trim().slice(0, 500)}`);
        }
        changed = true;
      }
      const head = await out(git, wt, ['rev-parse', 'HEAD']);

      // 3단계: 시험·빌드(새로 가져왔거나 아직 PR이 없을 때만 다시 한다), push
      const known = prNumber !== null ? await viewPr(gh, wt, prNumber) : null;
      const needChecks = input.runChecks !== undefined && (changed || known?.headRefOid !== head);
      if (needChecks && input.runChecks) {
        const check = await input.runChecks(wt);
        await cleanCheckArtifacts(ctx, wt, input.artifactDir);
        if (!check.ok) {
          return fail('verify_failed', '머지 결과의 시험·빌드가 실패했습니다.', {
            logTail: check.logTail,
          });
        }
      }
      if (known?.headRefOid !== head) {
        const push = await git.run(wt, ['push', 'origin', `${branch}:${branch}`], {
          allowFailure: true,
        });
        if (push.code !== 0) {
          return fail('git_error', `티켓 브랜치 push 실패: ${push.stderr.trim().slice(0, 300)}`);
        }
        if (ctx.repo)
          updateTicketBranch(ctx.repo, input.ticketId, { pushedAt: ctx.repo.clock.now() });
      }

      // 4단계: 같은 head의 열린 PR이 없으면 만든다.
      if (prNumber === null || known === null || known.state !== 'OPEN') {
        const list = await gh.run(
          wt,
          ['pr', 'list', '--head', branch, '--state', 'open', '--json', 'number,url'],
          { allowFailure: true },
        );
        let found: number | null = null;
        if (list.code === 0) {
          try {
            const arr = JSON.parse(list.stdout) as { number?: number }[];
            if (Array.isArray(arr) && typeof arr[0]?.number === 'number') found = arr[0].number;
          } catch {
            /* 목록을 못 읽으면 새로 만든다 */
          }
        }
        if (found !== null) {
          prNumber = found;
        } else {
          const gitDir = path.resolve(wt, await out(git, wt, ['rev-parse', '--git-dir']));
          const bodyFile = path.join(gitDir, 'DEVSERVER_PR_BODY');
          writeFileSync(bodyFile, input.body);
          let created;
          try {
            created = await gh.run(
              wt,
              [
                'pr',
                'create',
                '--base',
                input.defaultBranch,
                '--head',
                branch,
                '--title',
                input.title,
                '--body-file',
                bodyFile,
              ],
              { allowFailure: true },
            );
          } finally {
            rmSync(bodyFile, { force: true });
          }
          const n = created.code === 0 ? prNumberFromUrl(created.stdout) : null;
          if (n === null) {
            return fail(
              'gh_error',
              `PR을 만들지 못했습니다: ${created.stderr.trim().slice(0, 300)}`,
            );
          }
          prNumber = n;
        }
        if (ctx.repo) updateTicketBranch(ctx.repo, input.ticketId, { prNumber });
      }
      const num = prNumber;

      // 5단계: 머지 요청(검사·리뷰가 막으면 실패하므로 결과는 6단계의 조회로 판정한다)
      const gitDir = path.resolve(wt, await out(git, wt, ['rev-parse', '--git-dir']));
      const mergeFile = path.join(gitDir, 'DEVSERVER_PR_MERGE_BODY');
      writeFileSync(mergeFile, input.mergeBody);
      try {
        await gh.run(
          wt,
          [
            'pr',
            'merge',
            String(num),
            '--merge',
            '--match-head-commit',
            head,
            '--subject',
            input.title,
            '--body-file',
            mergeFile,
          ],
          { allowFailure: true },
        );
      } finally {
        rmSync(mergeFile, { force: true });
      }

      // 6단계
      const view = await viewPr(gh, wt, num);
      if (!view)
        return fail('gh_error', `PR #${num} 상태를 조회하지 못했습니다.`, { prNumber: num });
      if (view.state === 'MERGED') return await finishMerged(ctx, input, num, view);
      if (view.state === 'CLOSED') {
        return fail(
          'pr_closed',
          `PR #${num}이 머지되지 않고 닫혔습니다. "재시도"하면 새 PR을 만듭니다.`,
          {
            prNumber: num,
            prUrl: view.url,
          },
        );
      }
      if (
        view.reviewDecision === 'CHANGES_REQUESTED' ||
        view.reviewDecision === 'REVIEW_REQUIRED'
      ) {
        return fail(
          'review_required',
          `PR #${num}에 리뷰가 필요합니다(${view.reviewDecision}). GitHub에서 승인한 뒤 "재시도"하세요.`,
          { prNumber: num, prUrl: view.url },
        );
      }
      if (view.checks === 'failed') {
        return fail(
          'checks_failed',
          `PR #${num}의 필수 검사가 실패했습니다. GitHub에서 확인·수정한 뒤 "재시도"하세요.`,
          { prNumber: num, prUrl: view.url },
        );
      }
      if (view.mergeStateStatus === 'BEHIND') {
        if (attempt > MAX_PR_BEHIND_RETRIES) {
          return fail('behind_limit', '기본 브랜치가 계속 앞서가 PR을 갱신하지 못했습니다.', {
            prNumber: num,
            prUrl: view.url,
          });
        }
        continue;
      }
      // 검사 실행 중 또는 머지 큐 대기: 슬롯을 반납하고 60초 뒤 다시 본다.
      if ((input.waitedMs ?? 0) >= PR_PENDING_LIMIT_MS) {
        return fail('checks_timeout', `PR #${num}이 24시간 안에 머지되지 않았습니다.`, {
          prNumber: num,
          prUrl: view.url,
        });
      }
      return {
        status: 'pending',
        prNumber: num,
        prUrl: view.url,
        reason: 'checks',
        retryAfterSeconds: PR_RECHECK_SECONDS,
      };
    }
    return fail('behind_limit', '기본 브랜치가 계속 앞서가 PR을 갱신하지 못했습니다.');
  } catch (e) {
    await abortMergeAndRestore(ctx, wt, input.ticketKey).catch(() => {});
    if (e instanceof GitError || e instanceof GhError) return fail('git_error', e.message);
    throw e;
  }
}

/** `MERGED`: fetch 후 로컬 `<기본>` fast-forward(거부되면 경고만), 머지 commit·PR 번호 기록 */
async function finishMerged(
  ctx: GitContext,
  input: PrMergeInput,
  prNumber: number,
  view: PrView,
): Promise<PrMergeResult> {
  const { git } = ctx;
  let warning: string | undefined;
  const f = await git.run(input.projectDir, ['fetch', 'origin'], { allowFailure: true });
  if (f.code !== 0) warning = `머지 후 git fetch 실패: ${f.stderr.trim().slice(0, 200)}`;
  const remoteSha = await revParse(
    git,
    input.projectDir,
    `refs/remotes/origin/${input.defaultBranch}`,
  );
  const mergeSha = view.mergeCommitOid ?? remoteSha;
  if (!mergeSha) {
    return {
      status: 'failed',
      reason: 'gh_error',
      message: `PR #${prNumber}은 머지됐지만 머지 commit을 알 수 없습니다.`,
      prNumber,
      prUrl: view.url,
    };
  }
  const local = await revParse(git, input.projectDir, `refs/heads/${input.defaultBranch}`);
  if (
    local &&
    remoteSha &&
    local !== remoteSha &&
    (await isAncestor(git, input.projectDir, local, remoteSha))
  ) {
    const ok = await fastForwardLocal(git, input.projectDir, input.defaultBranch, local, remoteSha);
    if (!ok)
      warning = `로컬 ${input.defaultBranch}를 fast-forward하지 못했습니다(겹치는 미커밋 변경 등).`;
  }
  if (ctx.repo) {
    recordCommit(ctx.repo, {
      projectId: input.projectId,
      sha: mergeSha,
      ticketId: input.ticketId,
      runId: null,
      linkSource: 'server',
      origin: 'server',
      isMerge: 1,
      onDefaultBranch: 1,
      subject: subjectOf(input.title),
      committedAt: ctx.repo.clock.now(),
      pushedAt: ctx.repo.clock.now(),
    });
    updateTicketBranch(ctx.repo, input.ticketId, {
      mergeCommitSha: mergeSha,
      state: 'merged',
      prNumber,
    });
  }
  return { status: 'merged', mergeSha, prNumber, prUrl: view.url, ...(warning ? { warning } : {}) };
}
