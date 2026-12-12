import { lstat } from 'node:fs/promises';
import { MS_DAY, type CleanupDeps, type CleanupTarget, type Evaluation } from './types.js';
import { inspectTree, isCanonicalPath, treeBlocker } from './fs-inspect.js';
import { mountsInside } from './mounts.js';
import type { Protector } from './protect.js';
import { RootdUnavailableError } from '../adapters/host/rootd-client.js';

// 20 7.1절 3단계 "직전 재검사"이자 8.1절 미리보기의 판정. 삭제 절차 전체에서 같은 함수를 쓴다.

export const NO_ROOTD_REASON = '건너뜀(권한 도우미 없음)';

export interface ApprovedSnapshot {
  sizeBytes: number;
  modifiedAt: number | null;
  inode: number | null;
}

export async function evaluateTarget(
  d: CleanupDeps,
  protector: Protector,
  t: CleanupTarget,
  approved?: ApprovedSnapshot,
): Promise<Evaluation> {
  try {
    if (t.needsRootd) {
      if ((await d.rootd.status()) !== 'ok') return { ok: false, reason: NO_ROOTD_REASON };
      const size = t.estimate ? await t.estimate().catch(() => 0) : 0;
      return { ok: true, sizeBytes: size, modifiedAt: null, inode: null };
    }
    let st;
    try {
      st = await lstat(t.path);
    } catch {
      return { ok: false, reason: '이미 없음' };
    }
    if (st.isSymbolicLink()) return { ok: false, reason: '항목 경로가 심볼릭 링크' };
    if (!(await isCanonicalPath(t.path)))
      return { ok: false, reason: '경로 중간에 심볼릭 링크가 있음' };
    const mounts = await mountsInside(d.env.mountinfoPath, t.path);
    if (mounts === null) return { ok: false, reason: '마운트 정보를 읽지 못함' };
    if (mounts.length > 0) return { ok: false, reason: `마운트 지점 포함(${mounts[0]})` };

    const tree = await inspectTree(t.path, { now: () => d.clock.now() });
    // 패키지 폴더·worktree는 P4 예제 파일·`.git`(worktree 파일) 예외. 마운트(다른 장치)는 예외 없음
    const exempt = t.packageDir || t.rule === 'A5';
    const blocker = treeBlocker(
      exempt ? { crossDevice: tree.crossDevice, p4: null, hasGit: false } : tree,
    );
    if (blocker) return { ok: false, reason: blocker, protected: !tree.crossDevice };

    const basis = t.ageBasis ? await t.ageBasis() : tree.newestMtimeMs;
    const ageMs = d.clock.now() - basis;
    if (t.minAgeMs > 0 && ageMs < t.minAgeMs) {
      return {
        ok: false,
        reason: `경과 ${Math.max(0, Math.floor(ageMs / MS_DAY))}일 < ${Math.ceil(t.minAgeMs / MS_DAY)}일`,
      };
    }

    const prot = await protector.check(t.path, {
      allowDataRoot: t.allowDataRoot ?? false,
      packageDir: t.packageDir ?? false,
      skipRepoCheck: t.skipRepoCheck ?? false,
    });
    if (prot) return { ok: false, reason: prot, protected: true };
    const use = await protector.inUseReason(t.path);
    if (use) return { ok: false, reason: use };
    if (t.extraCheck) {
      const why = await t.extraCheck();
      if (why) return { ok: false, reason: why };
    }
    const ev: Evaluation = {
      ok: true,
      sizeBytes: t.estimate ? await t.estimate().catch(() => tree.bytes) : tree.bytes,
      modifiedAt: Math.floor(tree.newestMtimeMs),
      inode: st.ino,
    };
    if (
      approved &&
      (approved.sizeBytes !== tree.bytes ||
        approved.modifiedAt !== ev.modifiedAt ||
        approved.inode !== ev.inode)
    ) {
      return { ok: false, reason: '스캔 이후 크기·수정 시각·inode가 바뀜', stale: true };
    }
    return ev;
  } catch (e) {
    if (e instanceof RootdUnavailableError) return { ok: false, reason: NO_ROOTD_REASON };
    return { ok: false, reason: `검사 실패: ${(e as Error).message}` };
  }
}
