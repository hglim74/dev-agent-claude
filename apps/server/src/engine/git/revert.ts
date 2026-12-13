import { existsSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { GitContext } from './context.js';
import { operationInProgress, out } from './util.js';

// 09 8절(FR-GIT-12): 되돌리기 티켓의 첫 하위 항목은 run 직전에 서버가 그 worktree에서 `git revert --no-commit -m 1 M`을 실행한다.
// `decisions.md`는 HEAD 내용으로 되돌려 결정 기록을 지우지 않는다. 충돌은 AI가 5.3절 4항의 기준으로 해결한다.
// `<기본>`을 `reset`하거나 강제 push해 되돌리지 않고, 만든 `revert:` commit은 일반 머지 절차로 반영한다.

const MARKER = 'DEVSERVER_REVERT_APPLIED';

export type PrepareRevertResult =
  { ok: true; applied: boolean; conflictFiles: string[] } | { ok: false; message: string };

export async function prepareRevert(
  ctx: GitContext,
  input: { worktreePath: string; mergeSha: string },
): Promise<PrepareRevertResult> {
  const { git } = ctx;
  const wt = input.worktreePath;
  const gitDir = path.resolve(wt, await out(git, wt, ['rev-parse', '--git-dir']));
  const marker = path.join(gitDir, MARKER);
  // 이어하기·재시도·재개: 이미 적용했거나 충돌 해결이 진행 중이면 다시 실행하지 않는다.
  if (existsSync(marker) || (await operationInProgress(git, wt, existsSync)) === 'REVERT_HEAD') {
    return { ok: true, applied: false, conflictFiles: await unmerged(ctx, wt) };
  }
  const exists = await git.run(wt, ['cat-file', '-e', `${input.mergeSha}^{commit}`], {
    allowFailure: true,
  });
  if (exists.code !== 0)
    return { ok: false, message: `되돌릴 머지 commit이 없습니다: ${input.mergeSha}` };
  const r = await git.run(wt, ['revert', '--no-commit', '-m', '1', input.mergeSha], {
    allowFailure: true,
  });
  const conflictFiles = await unmerged(ctx, wt);
  if (r.code !== 0 && conflictFiles.length === 0) {
    await git.run(wt, ['revert', '--abort'], { allowFailure: true });
    return {
      ok: false,
      message: `git revert 실패: ${`${r.stderr}\n${r.stdout}`.trim().slice(0, 500)}`,
    };
  }
  // 결정 기록은 지우지 않는다: HEAD에 있으면 HEAD 내용으로 되돌린다.
  const inHead = await git.run(wt, ['cat-file', '-e', 'HEAD:decisions.md'], { allowFailure: true });
  if (inHead.code === 0) {
    await git.run(wt, ['checkout', 'HEAD', '--', 'decisions.md'], { allowFailure: true });
  }
  writeFileSync(marker, `${input.mergeSha}\n`);
  return { ok: true, applied: true, conflictFiles };
}

async function unmerged(ctx: GitContext, wt: string): Promise<string[]> {
  const r = await ctx.git.run(wt, ['diff', '--name-only', '--diff-filter=U'], {
    allowFailure: true,
  });
  return r.stdout.split('\n').filter(Boolean);
}
