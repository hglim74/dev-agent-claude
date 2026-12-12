import { lstat, readdir, realpath } from 'node:fs/promises';
import path from 'node:path';

// 20 3.2절 P4·P6와 5.1절 스캔이 쓰는 파일 트리 검사. 심볼릭 링크와 다른 장치(마운트)는 따라가지 않는다(7.3절).

const P4_EXT = /\.(jks|keystore|p12|pem|key)$/i;

/** P4: 서명 키·인증 정보 파일 이름 패턴(위치와 무관) */
export function isP4File(name: string): boolean {
  return (
    P4_EXT.test(name) ||
    name === 'key.properties' ||
    name.startsWith('.env') ||
    name.startsWith('adbkey')
  );
}

export interface TreeInfo {
  bytes: number;
  /** 항목 안 파일·폴더의 가장 최근 수정 시각(ms). 비어 있으면 항목 자신의 mtime */
  newestMtimeMs: number;
  files: number;
  /** P4 파일이 있으면 그 상대 경로 */
  p4: string | null;
  /** 안에 `.git`(P6)이 있음 */
  hasGit: boolean;
  /** 다른 장치(마운트 지점)를 만나 건너뛰었음 */
  crossDevice: boolean;
  partial: boolean;
}

export interface InspectOptions {
  /** 이 시각(epoch ms)을 넘으면 그때까지의 결과로 끝낸다(`partial`) */
  deadlineAt?: number;
  now?: () => number;
  /** 항목 수 상한(기본 2,000,000) */
  maxEntries?: number;
  /** 이 이름의 하위 폴더는 들어가지 않는다 */
  skipNames?: ReadonlySet<string>;
}

export async function inspectTree(root: string, opts: InspectOptions = {}): Promise<TreeInfo> {
  const now = opts.now ?? Date.now;
  const max = opts.maxEntries ?? 2_000_000;
  const rootStat = await lstat(root);
  const info: TreeInfo = {
    bytes: 0,
    newestMtimeMs: rootStat.mtimeMs,
    files: 0,
    p4: null,
    hasGit: false,
    crossDevice: false,
    partial: false,
  };
  if (!rootStat.isDirectory()) {
    info.bytes = rootStat.size;
    info.files = 1;
    if (isP4File(path.basename(root))) info.p4 = path.basename(root);
    return info;
  }
  let seen = 0;
  const stack: { dir: string; rel: string }[] = [{ dir: root, rel: '' }];
  while (stack.length > 0) {
    const { dir, rel } = stack.pop()!;
    if ((opts.deadlineAt !== undefined && now() > opts.deadlineAt) || seen > max) {
      info.partial = true;
      break;
    }
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      info.partial = true;
      continue;
    }
    for (const e of entries) {
      seen++;
      const abs = path.join(dir, e.name);
      const r = rel ? `${rel}/${e.name}` : e.name;
      let st;
      try {
        st = await lstat(abs);
      } catch {
        continue;
      }
      if (st.mtimeMs > info.newestMtimeMs) info.newestMtimeMs = st.mtimeMs;
      if (st.isSymbolicLink()) {
        info.files++;
        continue;
      }
      if (st.isDirectory()) {
        if (e.name === '.git') info.hasGit = true;
        if (st.dev !== rootStat.dev) {
          info.crossDevice = true;
          continue;
        }
        if (opts.skipNames?.has(e.name)) continue;
        stack.push({ dir: abs, rel: r });
        continue;
      }
      info.files++;
      info.bytes += st.size;
      if (e.name === '.git') info.hasGit = true;
      if (info.p4 === null && isP4File(e.name)) info.p4 = r;
    }
  }
  return info;
}

/** `realpath`가 입력과 같은가(경로 중간에 심볼릭 링크가 없는가) */
export async function isCanonicalPath(abs: string): Promise<boolean> {
  try {
    return (await realpath(abs)) === path.resolve(abs);
  } catch {
    return false;
  }
}

export function isInside(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** 후보·삭제 대상 트리에 들어 있으면 안 되는 것(마운트·키 파일·.git). 없으면 null */
export function treeBlocker(t: Pick<TreeInfo, 'crossDevice' | 'p4' | 'hasGit'>): string | null {
  if (t.crossDevice) return '다른 장치(마운트)를 포함';
  if (t.p4) return `키·인증 정보 포함(P4): ${t.p4}`;
  if (t.hasGit) return '.git 폴더 포함(P6)';
  return null;
}
