import path from 'node:path';
import { GitError } from '../../adapters/git/index.js';
import { recordCommit, updateTicketBranch } from '../../db/repos/vcs.js';
import type { GitContext } from './context.js';
import { subjectOf } from './commit-message.js';

// 09 3.2절·06 7.1절: commit은 서버만 만든다. 대상은 worktree의 변경 전체에서 제외 목록을 뺀 것이다.

/** 항상 제외: 서버 밖(옛 스크립트)이 쓰는 계획 파일 */
export const ALWAYS_EXCLUDED = ['plan.md', 'spec-plan.md'] as const;

/** 03 5절 `.gitignore` 공통 목록의 비밀 파일 패턴 */
export function isSecretPath(rel: string): boolean {
  const p = rel.replace(/\\/g, '/');
  const base = path.posix.basename(p);
  if (base === '.env.example') return false;
  if (base === '.env' || base.startsWith('.env.')) return true;
  if (/\.(jks|keystore)$/.test(base)) return true;
  if (base === 'key.properties') return true;
  if (/service-account.*\.json$/.test(base)) return true;
  if (p === '.claude/settings.local.json') return true;
  return /(^|\/)\.claude-(plan|spec|loop-task)-logs\//.test(p);
}

export interface ChangedEntry {
  path: string;
  /** git status의 XY 두 글자 */
  xy: string;
  /** 이미 index에 올라간 이름 변경의 옛 경로(`git add` 대상이 아님) */
  renamedFrom?: true;
}

/** `git status --porcelain -z --untracked-files=all` 파싱(이름 변경은 새 경로·옛 경로를 모두 돌려줌) */
export function parseStatusZ(raw: string): ChangedEntry[] {
  const parts = raw.split('\0');
  const out: ChangedEntry[] = [];
  for (let i = 0; i < parts.length; i++) {
    const rec = parts[i] as string;
    if (rec.length < 4) continue;
    const xy = rec.slice(0, 2);
    out.push({ path: rec.slice(3), xy });
    if (xy[0] === 'R' || xy[0] === 'C' || xy[1] === 'R' || xy[1] === 'C') {
      const orig = parts[++i];
      if (orig) out.push({ path: orig, xy: ' D', renamedFrom: true });
    }
  }
  return out;
}

export type CommitFailure =
  | 'paused' // 일시정지·대기 중 worktree(4.2절)
  | 'wrong_head'
  | 'secret_files'
  | 'unexpected_staged'
  | 'no_identity'
  | 'hook_rejected'
  | 'git_error';

export type CommitResult =
  | { ok: true; committed: true; sha: string; empty: boolean; files: string[] }
  | { ok: true; committed: false; sha: string; files: [] }
  | { ok: false; reason: CommitFailure; message: string; files?: string[] };

export interface CommitInput {
  projectId: string;
  worktreePath: string;
  /** 있으면 HEAD가 이 브랜치인지 확인한다 */
  expectedBranch?: string;
  message: string;
  /** 변경이 없어도 빈 commit을 만든다(구현 하위 티켓 항목, 4.3절) */
  allowEmpty?: boolean;
  /** `worktreeCopyFiles` 등 추가 제외 경로 */
  excludePaths?: readonly string[];
  ticketId?: string;
  runId?: string;
  origin?: 'server' | 'ai';
}

function isExcluded(rel: string, excludes: readonly string[]): boolean {
  return excludes.some((e) => rel === e || rel.startsWith(e.endsWith('/') ? e : `${e}/`));
}

export async function commitWorktree(ctx: GitContext, input: CommitInput): Promise<CommitResult> {
  const { git } = ctx;
  const wt = input.worktreePath;
  if (ctx.paused.isHeld(wt)) {
    return {
      ok: false,
      reason: 'paused',
      message: `일시정지·대기 중인 worktree에는 commit하지 않습니다(${ctx.paused.reasonOf(wt)}).`,
    };
  }
  const excludes = [...ALWAYS_EXCLUDED, ...(input.excludePaths ?? [])];
  try {
    if (input.expectedBranch) {
      const h = await git.run(wt, ['symbolic-ref', '--quiet', '--short', 'HEAD'], {
        allowFailure: true,
      });
      if (h.code !== 0 || h.stdout.trim() !== input.expectedBranch) {
        return {
          ok: false,
          reason: 'wrong_head',
          message: `worktree HEAD가 '${input.expectedBranch}'가 아닙니다.`,
        };
      }
    }
    const status = await git.run(wt, ['status', '--porcelain', '-z', '--untracked-files=all']);
    const entries = parseStatusZ(status.stdout);
    const targets = entries.filter((e) => !isExcluded(e.path, excludes));
    const secrets = targets.filter((e) => isSecretPath(e.path)).map((e) => e.path);
    if (secrets.length > 0) {
      return {
        ok: false,
        reason: 'secret_files',
        message: `비밀 파일 패턴과 일치하는 파일은 commit하지 않습니다: ${secrets.join(', ')}`,
        files: secrets,
      };
    }
    const files = [...new Set(targets.filter((e) => !e.renamedFrom).map((e) => e.path))];

    if (files.length > 0) {
      await git.run(wt, ['add', '-A', '--pathspec-from-file=-', '--pathspec-file-nul'], {
        input: files.join('\0') + '\0',
        env: { GIT_LITERAL_PATHSPECS: '1' },
      });
    }
    // 제외·비밀 경로가 이미 index에 올라가 있으면(AI가 add한 경우) 이번 commit에 섞이므로 중단한다.
    const staged = (await git.run(wt, ['diff', '--cached', '--name-only', '-z'])).stdout
      .split('\0')
      .filter(Boolean);
    const bad = staged.filter((f) => isExcluded(f, excludes) || isSecretPath(f));
    if (bad.length > 0) {
      return {
        ok: false,
        reason: 'unexpected_staged',
        message: `제외 대상이 index에 올라가 있습니다: ${bad.join(', ')}`,
        files: bad,
      };
    }

    if (staged.length === 0 && !input.allowEmpty) {
      const head = (await git.run(wt, ['rev-parse', 'HEAD'])).stdout.trim();
      return { ok: true, committed: false, sha: head, files: [] };
    }
    const args = ['commit', '-q', '-m', input.message];
    if (staged.length === 0) args.push('--allow-empty');
    const r = await git.run(wt, args, { allowFailure: true });
    if (r.code !== 0) {
      const text = `${r.stderr}\n${r.stdout}`;
      if (/Please tell me who you are|empty ident|unable to auto-detect email/i.test(text)) {
        return {
          ok: false,
          reason: 'no_identity',
          message: 'Git 작성자(user.name, user.email)가 설정되어 있지 않습니다.',
        };
      }
      if (/hook/i.test(text)) {
        return {
          ok: false,
          reason: 'hook_rejected',
          message: `Git hook이 commit을 거부했습니다: ${text.trim().slice(0, 500)}`,
        };
      }
      return {
        ok: false,
        reason: 'git_error',
        message: `commit 실패: ${text.trim().slice(0, 500)}`,
      };
    }
    const sha = (await git.run(wt, ['rev-parse', 'HEAD'])).stdout.trim();
    if (ctx.repo) {
      recordCommit(ctx.repo, {
        projectId: input.projectId,
        sha,
        ticketId: input.ticketId ?? null,
        runId: input.runId ?? null,
        linkSource: 'server',
        origin: input.origin ?? 'server',
        isMerge: 0,
        onDefaultBranch: 0,
        subject: subjectOf(input.message),
        committedAt: ctx.repo.clock.now(),
      });
      if (input.ticketId) updateTicketBranch(ctx.repo, input.ticketId, { headCommit: sha });
    }
    return { ok: true, committed: true, sha, empty: staged.length === 0, files: staged };
  } catch (e) {
    if (e instanceof GitError) return { ok: false, reason: 'git_error', message: e.message };
    throw e;
  }
}
