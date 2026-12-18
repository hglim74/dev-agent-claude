import { existsSync } from 'node:fs';
import type { GitContext } from './context.js';
import { dirtyFiles, operationInProgress } from './util.js';

// 19 핵심 결정 7: 새 하위 티켓이 메인 worktree를 이어받을 때 앞선 하위 티켓이 남긴 미커밋 변경은 지우지 않고
// `git stash push -u`로 보관한다. 진행 중인 merge·revert 등이 있으면 기존 처리가 우선이라 건드리지 않는다.

export type StashLeftoverResult =
  { ok: true; stashed: boolean; files: string[] } | { ok: false; message: string };

export async function stashLeftoverChanges(
  ctx: GitContext,
  input: { worktreePath: string; previousKey: string },
): Promise<StashLeftoverResult> {
  const { git } = ctx;
  const wt = input.worktreePath;
  if ((await operationInProgress(git, wt, existsSync)) !== null) {
    return { ok: true, stashed: false, files: [] };
  }
  const files = await dirtyFiles(git, wt);
  if (files.length === 0) return { ok: true, stashed: false, files };
  const r = await git.run(
    wt,
    ['stash', 'push', '-u', '-m', `devserver: ${input.previousKey} 잔여 변경`],
    { allowFailure: true },
  );
  if (r.code !== 0) {
    return {
      ok: false,
      message: `잔여 변경 보관(git stash) 실패: ${`${r.stderr}\n${r.stdout}`.trim().slice(0, 500)}`,
    };
  }
  return { ok: true, stashed: true, files };
}
