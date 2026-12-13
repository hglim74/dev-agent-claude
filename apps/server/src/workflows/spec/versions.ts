// 06 6.1절: 확정 버전 `vN`(기본 브랜치 first-parent에서 그 파일을 바꾼 N번째 commit, 이름 변경은 추적)과
// 개정안 `vN+M`(분기 시점 확정 버전 N + 브랜치의 M번째 개정). 새 문서는 `v0+1`부터다.

export interface FileChange {
  status: 'A' | 'M' | 'D' | 'R' | 'C' | 'T';
  path: string;
  /** `R`·`C`의 원래 경로 */
  oldPath: string | null;
}

export interface CommitChanges {
  sha: string;
  at: number;
  files: FileChange[];
}

export interface VersionState {
  /** 경로 → 확정 버전 수(삭제된 문서는 삭제 직전 값을 유지) */
  counts: Map<string, number>;
  /** 경로 → 삭제된 시각(되살리면 제거) */
  deleted: Map<string, number>;
  /** 경로 → 마지막으로 바꾼 시각 */
  updatedAt: Map<string, number>;
}

/** 오래된 것부터 순서대로 넘긴 commit들의 문서별 확정 버전을 센다. 이름 변경은 번호를 이어받는다. */
export function computeConfirmedVersions(commitsOldestFirst: readonly CommitChanges[]): VersionState {
  const counts = new Map<string, number>();
  const deleted = new Map<string, number>();
  const updatedAt = new Map<string, number>();
  for (const c of commitsOldestFirst) {
    for (const f of c.files) {
      if (f.status === 'D') {
        counts.set(f.path, (counts.get(f.path) ?? 0) + 1);
        deleted.set(f.path, c.at);
        updatedAt.set(f.path, c.at);
        continue;
      }
      const carried =
        f.status === 'R' && f.oldPath !== null ? (counts.get(f.oldPath) ?? 0) : (counts.get(f.path) ?? 0);
      counts.set(f.path, carried + 1);
      if (f.status === 'R' && f.oldPath !== null && f.oldPath !== f.path) {
        counts.delete(f.oldPath);
        deleted.delete(f.oldPath);
        updatedAt.delete(f.oldPath);
      }
      deleted.delete(f.path);
      updatedAt.set(f.path, c.at);
    }
  }
  return { counts, deleted, updatedAt };
}

export const confirmedName = (n: number): string => `v${n}`;
export const revisionName = (base: number, seq: number): string => `v${base}+${seq}`;

/**
 * 표시용 버전 이름. 개정이 없으면(`seq` 0) 확정 버전 `vN`, 있으면 `vN+M`.
 * 새 문서(`base`·`seq` 모두 신규)는 `v0+1`이 된다.
 */
export function versionLabel(base: number, seq: number): string {
  return seq <= 0 ? confirmedName(base) : revisionName(base, seq);
}

export interface BranchSeq {
  /** 경로 → 브랜치 개정 수 M */
  seq: Map<string, number>;
  /** 경로 → 분기 시점의 원래 경로(이름 변경 추적). 확정 버전 N을 찾는 열쇠 */
  origin: Map<string, string>;
}

/** 분기 이후 브랜치 commit(오래된 것부터)의 문서별 개정 수 M. 새 문서는 1부터 시작한다. */
export function computeBranchSeq(commitsOldestFirst: readonly CommitChanges[]): BranchSeq {
  const seq = new Map<string, number>();
  const origin = new Map<string, string>();
  for (const c of commitsOldestFirst) {
    for (const f of c.files) {
      const from = f.status === 'R' && f.oldPath !== null ? f.oldPath : f.path;
      const prev = seq.get(from) ?? 0;
      seq.set(f.path, prev + 1);
      origin.set(f.path, origin.get(from) ?? from);
      if (from !== f.path) {
        seq.delete(from);
        origin.delete(from);
      }
    }
  }
  return { seq, origin };
}
