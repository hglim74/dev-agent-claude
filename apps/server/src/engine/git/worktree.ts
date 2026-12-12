import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  appendFileSync,
  rmSync,
  statSync,
} from 'node:fs';
import path from 'node:path';
import { GitError } from '../../adapters/git/index.js';
import { getTicketBranch, upsertTicketBranch, updateTicketBranch } from '../../db/repos/vcs.js';
import type { GitContext } from './context.js';

// 09 4.1·4.2·4.3절: 티켓 브랜치 `ticket/<키>`와 worktree `<worktreeRoot>/<slug>/<티켓키>/`의 생성·재생성.

export const DECISIONS_UNION_LINE = 'decisions.md merge=union';

export const branchNameFor = (ticketKey: string): string => `ticket/${ticketKey}`;
export const worktreePathFor = (worktreeRoot: string, slug: string, ticketKey: string): string =>
  path.join(worktreeRoot, slug, ticketKey);

export type WorktreeFailure =
  | 'diverged' // 로컬 <기본>과 origin/<기본>이 갈라짐
  | 'branch_exists' // 서버가 기록하지 않은 같은 이름의 브랜치(로컬·원격)
  | 'parent_missing' // 하위 티켓의 상위 브랜치 없음
  | 'copy_rejected' // worktreeCopyFiles가 .gitignore 대상이 아님 등
  | 'setup_failed'
  | 'wrong_head' // 재생성하려는 경로가 다른 브랜치의 worktree
  | 'path_occupied'
  | 'git_error';

export interface WorktreeOk {
  ok: true;
  branch: string;
  worktreePath: string;
  baseCommit: string;
  headCommit: string;
  /** 폴더가 없어 다시 만들었다(미커밋 변경이 사라졌을 수 있음, 09 4.2절) */
  recreated: boolean;
  /** 관리자에게 보여줄 경고 코멘트용 문구 */
  warnings: string[];
}
export interface WorktreeFail {
  ok: false;
  reason: WorktreeFailure;
  message: string;
}
export type WorktreeResult = WorktreeOk | WorktreeFail;

export interface SetupResult {
  ok: boolean;
  message?: string;
}

export interface CreateWorktreeInput {
  projectId: string;
  /** 프로젝트 폴더(공용 Git 폴더가 있는 저장소) */
  projectDir: string;
  slug: string;
  worktreeRoot: string;
  ticketKey: string;
  /** DB 기록용. 없으면 기록하지 않는다 */
  ticketId?: string;
  defaultBranch: string;
  /** 하위 티켓이면 상위 티켓키. 분기점은 `ticket/<상위 키>` HEAD(4.3절) */
  parentKey?: string;
  /** 4.1절 2번 "로컬이 앞섬" 분기: push_failed 티켓의 머지 commit 판정 */
  isPushFailedTip?(sha: string): boolean;
  copyFiles?: readonly string[];
  /** `setupCommand` 실행기(샌드박스 연결은 실행기 단계). 없으면 건너뜀 */
  runSetup?(worktreePath: string): Promise<SetupResult>;
}

type Git = GitContext['git'];

async function out(git: Git, cwd: string, args: string[]): Promise<string> {
  return (await git.run(cwd, args)).stdout.trim();
}

async function refExists(git: Git, cwd: string, ref: string): Promise<boolean> {
  const r = await git.run(cwd, ['show-ref', '--verify', '--quiet', ref], { allowFailure: true });
  return r.code === 0;
}

async function revParse(git: Git, cwd: string, rev: string): Promise<string | null> {
  const r = await git.run(cwd, ['rev-parse', '--verify', '--quiet', `${rev}^{commit}`], {
    allowFailure: true,
  });
  return r.code === 0 ? r.stdout.trim() : null;
}

async function hasOrigin(git: Git, cwd: string): Promise<boolean> {
  const r = await git.run(cwd, ['remote'], { allowFailure: true });
  return (
    r.code === 0 &&
    r.stdout
      .split('\n')
      .map((s) => s.trim())
      .includes('origin')
  );
}

/** 공용 Git 폴더(`--git-common-dir`)의 절대 경로 */
export async function commonGitDir(git: Git, cwd: string): Promise<string> {
  const p = await out(git, cwd, ['rev-parse', '--git-common-dir']);
  return path.resolve(cwd, p);
}

/** 4.1절 4번: `info/attributes`에 `decisions.md merge=union`을 덧붙인다(추적 파일은 바꾸지 않음). */
export async function ensureDecisionsUnionAttribute(git: Git, cwd: string): Promise<boolean> {
  const dir = await commonGitDir(git, cwd);
  const file = path.join(dir, 'info', 'attributes');
  let text = '';
  if (existsSync(file)) {
    text = readFileSync(file, 'utf8');
    if (text.split('\n').some((l) => l.trim() === DECISIONS_UNION_LINE)) return false;
  }
  mkdirSync(path.dirname(file), { recursive: true });
  appendFileSync(
    file,
    `${text === '' || text.endsWith('\n') ? '' : '\n'}${DECISIONS_UNION_LINE}\n`,
  );
  return true;
}

/** `<기본>`이 checkout된 worktree 경로(없으면 null) */
async function worktreeHolding(git: Git, cwd: string, branch: string): Promise<string | null> {
  const txt = await out(git, cwd, ['worktree', 'list', '--porcelain']);
  let cur: string | null = null;
  for (const line of txt.split('\n')) {
    if (line.startsWith('worktree ')) cur = line.slice('worktree '.length);
    else if (line === `branch refs/heads/${branch}`) return cur;
  }
  return null;
}

/**
 * 로컬 `<기본>`을 `target`(원격 추적 브랜치의 해시)으로 fast-forward한다(09 5.2절 7단계의 방법).
 * checkout되어 있으면 그 worktree에서 `merge --ff-only`, 아니면 예상 해시를 지정한 `update-ref`.
 */
export async function fastForwardLocal(
  git: Git,
  cwd: string,
  branch: string,
  oldSha: string,
  target: string,
): Promise<boolean> {
  const holder = await worktreeHolding(git, cwd, branch);
  if (holder) {
    const r = await git.run(holder, ['merge', '--ff-only', target], { allowFailure: true });
    return r.code === 0;
  }
  const r = await git.run(cwd, ['update-ref', `refs/heads/${branch}`, target, oldSha], {
    allowFailure: true,
  });
  return r.code === 0;
}

export interface BasePoint {
  ref: string; // 분기에 쓸 해시
  warnings: string[];
}

/** 4.1절 2번: 로컬 `<기본>`과 `origin/<기본>`의 관계로 분기점을 정한다. */
export async function resolveDefaultBasePoint(
  git: Git,
  cwd: string,
  defaultBranch: string,
  remote: boolean,
  /** 로컬 끝이 push 실패한 머지 commit이면 true(DB의 push_failed 티켓으로 판정, 호출자가 주입) */
  isPushFailedTip: (sha: string) => boolean = () => false,
): Promise<BasePoint | { diverged: true } | { missing: true }> {
  const local = await revParse(git, cwd, `refs/heads/${defaultBranch}`);
  const origin = remote ? await revParse(git, cwd, `refs/remotes/origin/${defaultBranch}`) : null;
  if (!local && !origin) return { missing: true };
  if (!origin) return { ref: local as string, warnings: [] };
  if (!local) return { ref: origin, warnings: [] };
  if (local === origin) return { ref: local, warnings: [] };
  const isAnc = async (a: string, b: string): Promise<boolean> =>
    (await git.run(cwd, ['merge-base', '--is-ancestor', a, b], { allowFailure: true })).code === 0;
  if (await isAnc(local, origin)) {
    // 로컬이 뒤처짐
    if (await fastForwardLocal(git, cwd, defaultBranch, local, origin)) {
      return { ref: origin, warnings: [] };
    }
    return {
      ref: origin,
      warnings: [
        `로컬 ${defaultBranch}를 fast-forward하지 못해 origin/${defaultBranch}에서 분기했습니다.`,
      ],
    };
  }
  if (await isAnc(origin, local)) {
    // 로컬이 앞섬. push_failed 티켓의 머지 commit이 끝에 있으면 그 첫 번째 부모에서 분기한다.
    const parent = isPushFailedTip(local) ? await revParse(git, cwd, `${local}^1`) : null;
    return { ref: parent ?? local, warnings: [] };
  }
  return { diverged: true };
}

function safeRel(p: string): string | null {
  const norm = path.posix.normalize(p.replace(/\\/g, '/'));
  if (norm === '.' || norm.startsWith('../') || norm === '..' || path.posix.isAbsolute(norm)) {
    return null;
  }
  return norm;
}

/** 5번: `worktreeCopyFiles` 복사. `.gitignore` 대상이 아닌 파일은 거부한다(commit될 수 있음). */
export async function copyWorktreeFiles(
  git: Git,
  projectDir: string,
  worktreePath: string,
  files: readonly string[],
): Promise<{ ok: true; warnings: string[] } | { ok: false; message: string }> {
  const warnings: string[] = [];
  for (const raw of files) {
    const rel = safeRel(raw);
    if (!rel) return { ok: false, message: `worktreeCopyFiles 경로가 올바르지 않습니다: ${raw}` };
    const src = path.join(projectDir, rel);
    if (!existsSync(src)) {
      warnings.push(`worktreeCopyFiles의 '${rel}'가 프로젝트 폴더에 없어 건너뛰었습니다.`);
      continue;
    }
    const ignored = await git.run(worktreePath, ['check-ignore', '-q', '--', rel], {
      allowFailure: true,
    });
    if (ignored.code !== 0) {
      return {
        ok: false,
        message: `worktreeCopyFiles의 '${rel}'는 .gitignore 대상이 아니어서 commit될 수 있어 복사하지 않습니다.`,
      };
    }
    const dst = path.join(worktreePath, rel);
    mkdirSync(path.dirname(dst), { recursive: true });
    if (statSync(src).isDirectory()) cpSync(src, dst, { recursive: true });
    else copyFileSync(src, dst);
  }
  return { ok: true, warnings };
}

function fail(reason: WorktreeFailure, message: string): WorktreeFail {
  return { ok: false, reason, message };
}

function gitFail(e: unknown): WorktreeFail {
  if (e instanceof GitError) return fail('git_error', e.message);
  throw e;
}

/** 3~6단계 실패 시 이번에 만든 worktree와 commit 없는 브랜치만 되돌린다(GP-2·GP-3: 강제 삭제 없이 예상 해시 지정). */
async function rollback(
  ctx: GitContext,
  projectId: string,
  projectDir: string,
  worktreePath: string,
  branch: string,
  baseCommit: string,
): Promise<void> {
  await ctx.mutex.run(projectId, async () => {
    const r = await ctx.git.run(projectDir, ['worktree', 'remove', worktreePath], {
      allowFailure: true,
    });
    if (r.code !== 0) {
      // 복사한 무시 파일 등으로 거부되면 폴더를 직접 지우고 prune한다(이번에 만든 폴더만).
      rmSync(worktreePath, { recursive: true, force: true });
      await ctx.git.run(projectDir, ['worktree', 'prune'], { allowFailure: true });
    }
    const head = await revParse(ctx.git, projectDir, `refs/heads/${branch}`);
    if (head === baseCommit) {
      await ctx.git.run(projectDir, ['update-ref', '-d', `refs/heads/${branch}`, baseCommit], {
        allowFailure: true,
      });
    }
  });
}

/** 4.1절(요청 티켓)·4.3절(하위 티켓) 생성. 이미 있으면 `ensureWorktree`와 같게 동작한다. */
export async function createTicketWorktree(
  ctx: GitContext,
  input: CreateWorktreeInput,
): Promise<WorktreeResult> {
  const { git, mutex } = ctx;
  const { projectDir, ticketKey } = input;
  const branch = branchNameFor(ticketKey);
  const wt = worktreePathFor(input.worktreeRoot, input.slug, ticketKey);
  const known = ctx.repo && input.ticketId ? getTicketBranch(ctx.repo, input.ticketId) : undefined;

  try {
    const existingLocal = await refExists(git, projectDir, `refs/heads/${branch}`);
    if (existingLocal && known) return await ensureWorktree(ctx, input);

    const created = await mutex.run(
      input.projectId,
      async (): Promise<WorktreeFail | { base: string; warnings: string[] }> => {
        const remote = !input.parentKey && (await hasOrigin(git, projectDir));
        if (remote) await git.run(projectDir, ['fetch', '--prune', 'origin']);
        // 서버가 기록하지 않은 같은 이름의 브랜치는 덮어쓰지 않는다.
        if (
          existingLocal ||
          (remote && (await refExists(git, projectDir, `refs/remotes/origin/${branch}`)))
        ) {
          return fail(
            'branch_exists',
            `같은 이름의 브랜치 '${branch}'가 이미 있습니다(서버가 만든 것이 아님).`,
          );
        }
        let base: string;
        let warnings: string[] = [];
        if (input.parentKey) {
          const p = await revParse(git, projectDir, `refs/heads/${branchNameFor(input.parentKey)}`);
          if (!p)
            return fail(
              'parent_missing',
              `상위 브랜치 '${branchNameFor(input.parentKey)}'가 없습니다.`,
            );
          base = p;
        } else {
          const bp = await resolveDefaultBasePoint(
            git,
            projectDir,
            input.defaultBranch,
            remote,
            input.isPushFailedTip,
          );
          if ('diverged' in bp) {
            return fail(
              'diverged',
              `로컬 ${input.defaultBranch}와 origin/${input.defaultBranch}가 갈라졌습니다. 정리한 뒤 재시도하세요.`,
            );
          }
          if ('missing' in bp)
            return fail('git_error', `기본 브랜치 '${input.defaultBranch}'를 찾을 수 없습니다.`);
          base = bp.ref;
          warnings = bp.warnings;
        }
        if (existsSync(wt)) return fail('path_occupied', `worktree 경로가 이미 있습니다: ${wt}`);
        mkdirSync(path.dirname(wt), { recursive: true });
        await git.run(projectDir, ['worktree', 'add', '--no-track', '-b', branch, wt, base]);
        await ensureDecisionsUnionAttribute(git, projectDir);
        return { base, warnings };
      },
    );
    if ('ok' in created) return created;

    const warnings = [...created.warnings];
    const copy = await copyWorktreeFiles(git, projectDir, wt, input.copyFiles ?? []);
    if (!copy.ok) {
      await rollback(ctx, input.projectId, projectDir, wt, branch, created.base);
      return fail('copy_rejected', copy.message);
    }
    warnings.push(...copy.warnings);
    if (input.runSetup) {
      const s = await input.runSetup(wt);
      if (!s.ok) {
        await rollback(ctx, input.projectId, projectDir, wt, branch, created.base);
        return fail('setup_failed', s.message ?? 'setupCommand가 실패했습니다.');
      }
    }
    if (ctx.repo && input.ticketId) {
      upsertTicketBranch(ctx.repo, {
        ticketId: input.ticketId,
        branchName: branch,
        worktreePath: wt,
        baseCommit: created.base,
        headCommit: created.base,
        state: 'active',
      });
    }
    return {
      ok: true,
      branch,
      worktreePath: wt,
      baseCommit: created.base,
      headCommit: created.base,
      recreated: false,
      warnings,
    };
  } catch (e) {
    return gitFail(e);
  }
}

/**
 * 4.2절: worktree 폴더가 있으면 그대로 두고, 없고 브랜치가 있으면 `prune` 후 `worktree add <경로> <브랜치>`로 다시 만든다.
 * 재생성하면 `recreated=true`이고 호출자는 새 AI 세션을 쓰고 "사라진 미커밋 변경이 있을 수 있다" 코멘트를 남긴다.
 */
export async function ensureWorktree(
  ctx: GitContext,
  input: CreateWorktreeInput,
): Promise<WorktreeResult> {
  const { git, mutex } = ctx;
  const branch = branchNameFor(input.ticketKey);
  const wt = worktreePathFor(input.worktreeRoot, input.slug, input.ticketKey);
  try {
    const branchSha = await revParse(git, input.projectDir, `refs/heads/${branch}`);
    if (!branchSha)
      return fail('git_error', `브랜치 '${branch}'가 없어 worktree를 다시 만들 수 없습니다.`);
    const rec = ctx.repo && input.ticketId ? getTicketBranch(ctx.repo, input.ticketId) : undefined;
    const baseCommit = rec?.baseCommit ?? branchSha;

    if (existsSync(path.join(wt, '.git'))) {
      const head = await git.run(wt, ['symbolic-ref', '--quiet', '--short', 'HEAD'], {
        allowFailure: true,
      });
      // 머지 중 detached HEAD는 서버 머지 작업이 관리하므로 브랜치 이름이 맞을 때만 통과시킨다.
      if (head.code === 0 && head.stdout.trim() !== branch) {
        return fail(
          'wrong_head',
          `worktree '${wt}'의 HEAD가 '${branch}'가 아닙니다(${head.stdout.trim()}).`,
        );
      }
      return {
        ok: true,
        branch,
        worktreePath: wt,
        baseCommit,
        headCommit: branchSha,
        recreated: false,
        warnings: [],
      };
    }
    if (existsSync(wt))
      return fail('path_occupied', `worktree 경로가 worktree가 아닌 폴더로 이미 있습니다: ${wt}`);

    await mutex.run(input.projectId, async () => {
      await git.run(input.projectDir, ['worktree', 'prune']);
      mkdirSync(path.dirname(wt), { recursive: true });
      await git.run(input.projectDir, ['worktree', 'add', wt, branch]);
      await ensureDecisionsUnionAttribute(git, input.projectDir);
    });
    const warnings = [
      'worktree 폴더가 없어 다시 만들었습니다. 사라진 미커밋 변경이 있을 수 있습니다.',
    ];
    const copy = await copyWorktreeFiles(git, input.projectDir, wt, input.copyFiles ?? []);
    if (!copy.ok) return fail('copy_rejected', copy.message);
    warnings.push(...copy.warnings);
    if (input.runSetup) {
      const s = await input.runSetup(wt);
      if (!s.ok) return fail('setup_failed', s.message ?? 'setupCommand가 실패했습니다.');
    }
    if (ctx.repo && input.ticketId) {
      updateTicketBranch(ctx.repo, input.ticketId, { worktreePath: wt });
    }
    return {
      ok: true,
      branch,
      worktreePath: wt,
      baseCommit,
      headCommit: branchSha,
      recreated: true,
      warnings,
    };
  } catch (e) {
    return gitFail(e);
  }
}
