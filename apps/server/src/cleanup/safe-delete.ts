import { rename, lstat } from 'node:fs/promises';
import {
  acquireCleanupLock,
  addCleanupItem,
  appendAudit,
  getProject,
  releaseCleanupLock,
  updateCleanupItem,
  type CleanupItemRow,
  type RepoDeps,
} from '../db/repos/index.js';
import { RootdUnavailableError } from '../adapters/host/rootd-client.js';
import { evaluateTarget, NO_ROOTD_REASON, type ApprovedSnapshot } from './evaluate.js';
import { projectBusyReason } from './progress.js';
import type { Protector } from './protect.js';
import type { CleanupDeps, CleanupTarget } from './types.js';

// 20 7.1절: 항목 1개의 삭제 절차(잠금 → 직전 재검사 → 이름 바꾸기 → 사용 중 재확인 → 삭제 기록 → 삭제 → 잠금 해제).

export const DEL_SUFFIX = '.devserver-del-';

export interface DeleteContext {
  runId: string;
  protector: Protector;
  /** DB 기록(ENOSPC면 예약 파일을 지우고 한 번 더). 기록할 수 없으면 던지고, 그러면 삭제하지 않는다(NFR-5) */
  rec: <T>(fn: () => T) => Promise<T>;
  /** 승인 삭제(관리자). 감사 로그의 행위자 */
  actorId?: string | null;
  /** 이미 있는 후보 항목(승인 삭제) */
  item?: CleanupItemRow;
  approved?: ApprovedSnapshot;
  ip?: string | null;
}

export interface DeleteOutcome {
  state: 'deleted' | 'skipped' | 'failed';
  reason: string | null;
  freedBytes: number;
  itemId: string | null;
}

export async function deleteTarget(
  d: CleanupDeps,
  t: CleanupTarget,
  ctx: DeleteContext,
): Promise<DeleteOutcome> {
  const { repo, log } = d;
  const actor = ctx.actorId ?? null;
  const ip = ctx.ip ?? null;
  const audit = (
    item: string | null,
    result: 'success' | 'failure' | 'denied',
    extra: object,
  ): void => {
    appendAudit(repo, {
      actorType: actor ? 'admin' : 'system',
      actorId: actor,
      action: 'cleanup.delete',
      targetType: 'cleanup_item',
      targetId: item,
      projectId: t.projectId,
      after: { rule: t.rule, path: t.path, ...extra },
      result,
      ip,
    });
  };
  let itemId: string | null = ctx.item?.id ?? null;
  const record = async (
    state: CleanupItemRow['state'],
    reason: string | null,
    extra: Partial<Pick<CleanupItemRow, 'sizeBytes' | 'renamedPath'>> & {
      modifiedAt?: number | null;
      inode?: number | null;
    } = {},
  ): Promise<void> => {
    await ctx.rec(() => {
      if (itemId) {
        updateCleanupItem(repo, itemId, { state, reason, ...extra });
      } else {
        const row = addCleanupItem(repo, {
          runId: ctx.runId,
          rule: t.rule,
          path: t.path,
          state,
          reason,
          projectId: t.projectId,
          sizeBytes: extra.sizeBytes ?? 0,
          modifiedAt: extra.modifiedAt ?? null,
          inode: extra.inode ?? null,
          renamedPath: extra.renamedPath ?? null,
        });
        itemId = row.id;
      }
    });
  };
  const skip = async (reason: string): Promise<DeleteOutcome> => {
    if (reason !== '이미 없음' || ctx.item) await record('skipped', reason);
    return { state: 'skipped', reason, freedBytes: 0, itemId };
  };

  // 1. 잠금: 같은 쓰기 트랜잭션에서 3.1절을 다시 검사하고 잠금을 넣는다.
  const projectId = t.projectId ?? ctx.protector.owningProject(t.path)?.id ?? null;
  let lockedReason: string | null;
  try {
    lockedReason = repo.db.transaction(
      (tx) => {
        const r = { ...repo, db: tx } as unknown as RepoDeps;
        if (projectId) {
          const p = getProject(r, projectId);
          if (p) {
            const busy = projectBusyReason(r, p, d.lockProbe);
            if (busy) return busy;
          }
        }
        return acquireCleanupLock(r, { path: t.path, projectId, runId: ctx.runId })
          ? null
          : '이미 정리 중인 경로';
      },
      { behavior: 'immediate' },
    );
  } catch (e) {
    return skip(`잠금 실패: ${(e as Error).message}`);
  }
  if (lockedReason) return skip(lockedReason);

  let renamed: string | null = null;
  try {
    // 3. 직전 재검사(경로 확정·경과·보호·사용 중·마운트·규칙별 조건·승인 스냅샷)
    const ev = await evaluateTarget(d, ctx.protector, t, ctx.approved);
    if (!ev.ok) {
      if (ctx.approved && itemId) audit(itemId, 'denied', { reason: ev.reason });
      return await skip(ev.reason);
    }

    if (t.tool) {
      // A1·A5·도우미 명령: 4·5단계 생략
      await record('deleting', null, { sizeBytes: ev.sizeBytes });
      try {
        const r = await t.tool();
        if (r.skipReason) {
          await record('skipped', r.skipReason);
          return { state: 'skipped', reason: r.skipReason, freedBytes: 0, itemId };
        }
        const freed = r.freedBytes ?? ev.sizeBytes;
        await record('deleted', null, { sizeBytes: freed });
        audit(itemId, 'success', { sizeBytes: freed });
        t.onDeleted?.();
        return { state: 'deleted', reason: null, freedBytes: freed, itemId };
      } catch (e) {
        const reason =
          e instanceof RootdUnavailableError
            ? NO_ROOTD_REASON
            : (e as Error).message.split('\n')[0]!;
        const state = e instanceof RootdUnavailableError ? 'skipped' : 'failed';
        await record(state, reason);
        if (state === 'failed') audit(itemId, 'failure', { reason });
        return { state, reason, freedBytes: 0, itemId };
      }
    }

    // 4. 이름 바꾸기(같은 상위에서 원자적으로). 기록을 먼저 남겨 중단 복구가 판단할 수 있게 한다.
    const planned = `${t.path}${DEL_SUFFIX}${itemId ?? d.repo.ids.next()}`;
    await record('deleting', null, {
      sizeBytes: ev.sizeBytes,
      modifiedAt: ev.modifiedAt,
      inode: ev.inode,
      renamedPath: planned,
    });
    try {
      await rename(t.path, planned);
    } catch (e) {
      await record('skipped', `이름 바꾸기 실패: ${(e as Error).message}`, { renamedPath: null });
      return { state: 'skipped', reason: '이름 바꾸기 실패', freedBytes: 0, itemId };
    }
    renamed = planned;

    // 5. P1 한 번 더. 사용 중이면 원래 이름으로 되돌린다.
    const use = await ctx.protector.inUseReason(planned);
    if (use) {
      const originalFree = await lstat(t.path).then(
        () => false,
        () => true,
      );
      if (originalFree) {
        await rename(planned, t.path);
        await record('skipped', use, { renamedPath: null });
      } else {
        log.warn('cleanup.restore_conflict', '되돌릴 이름이 이미 있어 이름 바꾼 쪽을 남깁니다.', {
          path: t.path,
          renamed: planned,
        });
        await record('skipped', `${use} — 이름 바꾼 경로를 남김(${planned})`);
      }
      renamed = null;
      return { state: 'skipped', reason: use, freedBytes: 0, itemId };
    }

    // 6. 삭제(한 번에 1개, ionice·nice)
    const r = await d.deleter.remove(planned);
    if (!r.ok) {
      const reason = r.error ?? '삭제 실패';
      await record('failed', reason);
      audit(itemId, 'failure', { reason, renamedPath: planned });
      log.warn('cleanup.delete_failed', '정리 삭제에 실패했습니다.', { path: t.path, reason });
      return { state: 'failed', reason, freedBytes: 0, itemId };
    }
    await record('deleted', null, { renamedPath: null });
    audit(itemId, 'success', { sizeBytes: ev.sizeBytes });
    t.onDeleted?.();
    return { state: 'deleted', reason: null, freedBytes: ev.sizeBytes, itemId };
  } catch (e) {
    // 기록을 쓸 수 없는 경우 등: 삭제하지 않고 건너뛴다(이름을 바꿨다면 되돌린다).
    if (renamed) await rename(renamed, t.path).catch(() => undefined);
    log.error('cleanup.record_failed', '정리 기록을 쓰지 못해 삭제하지 않았습니다.', {
      err: e,
      path: t.path,
    });
    return { state: 'skipped', reason: '기록을 쓸 수 없음', freedBytes: 0, itemId };
  } finally {
    releaseCleanupLock(repo, t.path);
  }
}
