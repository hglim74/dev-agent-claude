import { lstat } from 'node:fs/promises';
import type { Deleter } from '../adapters/host/delete.js';
import {
  clearAllCleanupLocks,
  getRunningCleanupRun,
  listDeletingItems,
  markCleanupRunInterrupted,
  updateCleanupItem,
  type RepoDeps,
} from '../db/repos/index.js';
import type { ModuleLogger } from '../logging/index.js';

// 20 7.3절·ERR-CLN-4: 서버가 삭제 중 종료되면 기동 시 `deleting` 기록의 `.devserver-del-<ID>` 경로를 마저 지우고
// 남은 잠금을 모두 푼다. 이름 바꾸기 전에 끊긴 항목은 `skipped`로 닫는다. 끝나지 않은 회차는 `interrupted`다.

export interface CleanupRecoveryResult {
  resumedDeletes: number;
  skipped: number;
  locksCleared: number;
  interruptedRun: boolean;
}

export async function recoverCleanup(
  repo: RepoDeps,
  deleter: Deleter,
  log: ModuleLogger,
): Promise<CleanupRecoveryResult> {
  const out: CleanupRecoveryResult = {
    resumedDeletes: 0,
    skipped: 0,
    locksCleared: 0,
    interruptedRun: false,
  };
  for (const item of listDeletingItems(repo)) {
    const renamed = item.renamedPath;
    const there = renamed
      ? await lstat(renamed).then(
          () => true,
          () => false,
        )
      : false;
    if (!renamed || !there || !renamed.includes('.devserver-del-')) {
      updateCleanupItem(repo, item.id, {
        state: 'skipped',
        reason: '서버 종료로 이름 바꾸기 전에 중단됨',
        renamedPath: null,
      });
      out.skipped++;
      continue;
    }
    const r = await deleter.remove(renamed);
    if (r.ok) {
      updateCleanupItem(repo, item.id, {
        state: 'deleted',
        reason: '재기동 후 삭제 완료',
        renamedPath: null,
      });
      out.resumedDeletes++;
    } else {
      updateCleanupItem(repo, item.id, { state: 'failed', reason: r.error ?? '삭제 실패' });
      log.warn('cleanup.recover_failed', '중단된 정리 삭제를 마무리하지 못했습니다.', {
        path: renamed,
        reason: r.error,
      });
    }
  }
  out.locksCleared = clearAllCleanupLocks(repo);
  const open = getRunningCleanupRun(repo);
  if (open) {
    markCleanupRunInterrupted(repo, open.id);
    out.interruptedRun = true;
  }
  if (out.resumedDeletes + out.skipped + out.locksCleared > 0 || out.interruptedRun) {
    log.info('cleanup.recovered', '정리 중단 상태를 복구했습니다.', { ...out });
  }
  return out;
}
