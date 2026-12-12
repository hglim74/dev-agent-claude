import { lstat, readdir } from 'node:fs/promises';
import path from 'node:path';
import type { CleanupRule } from '@devserver/shared';
import { RootdUnavailableError } from '../adapters/host/rootd-client.js';
import { A8_ARTIFACTS, artifactConditions } from './allowlist.js';
import { inspectTree, isInside, treeBlocker } from './fs-inspect.js';
import { liveProjects, worktreeRootOf } from './progress.js';
import type { Protector } from './protect.js';
import { GB, MS_DAY, type CleanupDeps } from './types.js';

// 20 5.1절: 허용 목록을 모두 처리하고도 `D < targetGb`면 후보를 수집한다. 후보는 보고만 하고 관리자가 승인한 것만 지운다.
// 스캔은 최대 10분(넘으면 그때까지의 결과, "일부만 검색"), 심볼릭 링크와 다른 마운트 지점은 따라가지 않는다.

export const SCAN_BUDGET_MS = 10 * 60_000;
export const MAX_CANDIDATES = 200;

export interface Candidate {
  rule: CleanupRule;
  path: string;
  sizeBytes: number;
  modifiedAt: number | null;
  inode: number | null;
}

const MB = 1_000_000;

/** 분류별 "지웠을 때의 영향" 문구와 삭제 가능 여부 */
export function describeRule(rule: CleanupRule): { removable: boolean; impact: string } {
  switch (rule) {
    case 'downloads':
      return { removable: true, impact: '내려받은 파일이 사라집니다. 되돌릴 수 없습니다.' };
    case 'large_file':
      return {
        removable: true,
        impact: '문서·미디어 등 큰 파일이 사라집니다. 되돌릴 수 없습니다.',
      };
    case 'unregistered_build':
      return {
        removable: true,
        impact:
          '다음 빌드에서 다시 만들어야 합니다. 서버가 사용 중인지 알 수 없어 자동 삭제하지 않습니다.',
      };
    case 'local_repo':
      return {
        removable: true,
        impact: '로컬에서 만든 패키지가 섞여 있을 수 있어 다시 받을 수 없을 수 있습니다.',
      };
    case 'android_avd':
      return { removable: true, impact: 'Android 가상 기기와 그 설정(.ini)이 사라집니다.' };
    case 'docker_image':
      return { removable: true, impact: '이미지를 다시 받거나 만들어야 합니다.' };
    case 'docker_volume':
      return { removable: true, impact: '데이터가 사라질 수 있습니다.' };
    case 'snap_revision':
      return { removable: true, impact: '비활성 snap 리비전이 제거됩니다.' };
    case 'unremovable':
      return { removable: false, impact: '호스트에서 직접 확인하세요(서버가 지울 수 없음).' };
    default:
      return { removable: false, impact: '' };
  }
}

export async function scanCandidates(
  d: CleanupDeps,
  protector: Protector,
): Promise<{ items: Candidate[]; partial: boolean }> {
  const { env, clock, repo } = d;
  const deadlineAt = clock.now() + SCAN_BUDGET_MS;
  const over = (): boolean => clock.now() > deadlineAt;
  const now = (): number => clock.now();
  const out: Candidate[] = [];
  let partialCount = 0;

  const roots = protector.quickProtectedRoots();
  const inProtected = (p: string): boolean => roots.some((r) => isInside(r, p));
  const add = async (
    rule: CleanupRule,
    abs: string,
    minBytes: number,
    minAgeMs: number,
  ): Promise<boolean> => {
    let st;
    try {
      st = await lstat(abs);
    } catch {
      return false;
    }
    if (st.isSymbolicLink()) return false;
    const t = await inspectTree(abs, { deadlineAt, now });
    partialCount += Number(t.partial);
    if (treeBlocker(t)) return false;
    if (t.bytes < minBytes || (minAgeMs > 0 && now() - t.newestMtimeMs < minAgeMs)) return false;
    if (await protector.check(abs)) return false;
    if (await protector.inUseReason(abs)) return false;
    out.push({
      rule,
      path: abs,
      sizeBytes: t.bytes,
      modifiedAt: Math.floor(t.newestMtimeMs),
      inode: st.ino,
    });
    return true;
  };

  const home = env.homeDir;
  const entriesOf = async (dir: string): Promise<string[]> =>
    readdir(dir)
      .then((n) => n.map((x) => path.join(dir, x)))
      .catch(() => []);

  // 다운로드
  const downloadDirs = [path.join(home, 'Downloads'), path.join(home, '다운로드')];
  for (const dir of downloadDirs) {
    for (const e of await entriesOf(dir)) {
      if (over()) {
        partialCount++;
        break;
      }
      await add('downloads', e, 100 * MB, 30 * MS_DAY);
    }
  }

  // Android 가상 기기
  for (const e of await entriesOf(path.join(home, '.android', 'avd'))) {
    if (over()) {
      partialCount++;
      break;
    }
    if (e.endsWith('.avd')) await add('android_avd', e, 500 * MB, 30 * MS_DAY);
  }

  // 로컬에서 만든 것이 섞일 수 있는 저장소
  for (const rel of ['.m2/repository', '.pub-cache/hosted']) {
    if (over()) {
      partialCount++;
      break;
    }
    await add('local_repo', path.join(home, rel), 500 * MB, 0);
  }

  // 홈의 나머지 큰 파일 + 미등록 저장소의 빌드 산출물
  const skipTop = new Set([
    'Downloads',
    '다운로드',
    '.m2',
    '.pub-cache',
    '.android',
    '.gradle',
    '.npm',
    '.cache',
    '.local',
    'node_modules',
  ]);
  const registered = liveProjects(repo).map((p) => p.folderPath);
  const wtRoot = worktreeRootOf(repo, env.dataRoot);
  const homeStat = await lstat(home).catch(() => null);
  const stack: { dir: string; depth: number }[] = [{ dir: home, depth: 0 }];
  while (stack.length > 0 && homeStat) {
    if (over()) {
      partialCount++;
      break;
    }
    const { dir, depth } = stack.pop()!;
    let names;
    try {
      names = await readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    if (names.some((n) => n.name === '.git')) {
      // Git 저장소: 등록되지 않은 것만 빌드 산출물을 본다. 안으로는 더 들어가지 않는다.
      if (!registered.some((r) => isInside(r, dir) || isInside(dir, r)) && !isInside(wtRoot, dir)) {
        for (const rel of A8_ARTIFACTS) {
          const abs = path.join(dir, rel);
          if (await artifactConditions(d, dir, rel)) continue;
          await add('unregistered_build', abs, 500 * MB, 0);
        }
      }
      continue;
    }
    for (const n of names) {
      const abs = path.join(dir, n.name);
      if (n.isSymbolicLink()) continue;
      if (depth === 0 && skipTop.has(n.name)) continue;
      if (inProtected(abs)) continue;
      if (n.isDirectory()) {
        const st = await lstat(abs).catch(() => homeStat);
        if (st.dev !== homeStat.dev || depth >= 6) continue;
        stack.push({ dir: abs, depth: depth + 1 });
      } else {
        const st = await lstat(abs).catch(() => ({ size: 0, mtimeMs: 0 }));
        if (st.size >= GB && now() - st.mtimeMs >= 90 * MS_DAY) {
          await add('large_file', abs, GB, 90 * MS_DAY);
        }
      }
    }
  }

  // Docker·snap
  try {
    const r = await d.rootd.call({ cmd: 'docker-list' });
    const data = (r.ok ? r.data : null) as {
      images?: { id: string; sizeBytes?: number; inUse?: boolean }[];
      volumes?: { name: string; sizeBytes?: number; inUse?: boolean }[];
    } | null;
    for (const i of data?.images ?? []) {
      if (!i.inUse) {
        out.push({
          rule: 'docker_image',
          path: `docker:image:${i.id}`,
          sizeBytes: i.sizeBytes ?? 0,
          modifiedAt: null,
          inode: null,
        });
      }
    }
    for (const v of data?.volumes ?? []) {
      if (!v.inUse) {
        out.push({
          rule: 'docker_volume',
          path: `docker:volume:${v.name}`,
          sizeBytes: v.sizeBytes ?? 0,
          modifiedAt: null,
          inode: null,
        });
      }
    }
  } catch (e) {
    if (!(e instanceof RootdUnavailableError))
      d.log.warn('cleanup.docker_list_failed', 'Docker 목록 조회 실패', { err: e });
  }
  try {
    for (const s of (await env.listDisabledSnaps?.()) ?? []) {
      out.push({
        rule: 'snap_revision',
        path: `snap:${s.name}:${s.revision}`,
        sizeBytes: s.sizeBytes,
        modifiedAt: null,
        inode: null,
      });
    }
  } catch (e) {
    d.log.warn('cleanup.snap_list_failed', 'snap 목록 조회 실패', { err: e });
  }

  // 서버가 지울 수 없는 대용량(홈 밖): 크기와 경로만
  for (const root of env.hostRoots) {
    for (const e of await entriesOf(root)) {
      if (over()) {
        partialCount++;
        break;
      }
      if (isInside(env.dataRoot, e) || isInside(env.homeDir, e)) continue;
      const st = await lstat(e).catch(() => null);
      if (!st || st.isSymbolicLink()) continue;
      const t = await inspectTree(e, { deadlineAt, now });
      partialCount += Number(t.partial);
      if (t.bytes >= GB) {
        out.push({
          rule: 'unremovable',
          path: e,
          sizeBytes: t.bytes,
          modifiedAt: Math.floor(t.newestMtimeMs),
          inode: st.ino,
        });
      }
    }
  }

  const partial = partialCount > 0;
  out.sort((a, b) => b.sizeBytes - a.sizeBytes || a.path.localeCompare(b.path));
  return { items: out.slice(0, MAX_CANDIDATES), partial };
}
