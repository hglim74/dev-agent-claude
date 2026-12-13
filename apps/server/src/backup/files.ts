import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { MANIFEST_NAME, type Manifest, type ManifestFile } from './types.js';

// 파일 해시·manifest 입출력·디렉터리 복사(하드링크 증분 포함). 권한은 폴더 700·파일 600.

export function sha256File(file: string): string {
  const h = createHash('sha256');
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.allocUnsafe(1 << 20);
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      h.update(buf.subarray(0, n));
    }
  } finally {
    fs.closeSync(fd);
  }
  return h.digest('hex');
}

export function mkPrivateDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
}

/** 폴더 안 모든 일반 파일(상대 경로, 정렬). manifest는 제외. 심볼릭 링크는 따라가지 않고 건너뛴다. */
export function listFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (rel: string): void => {
    const abs = path.join(root, rel);
    for (const e of fs.readdirSync(abs, { withFileTypes: true })) {
      const r = rel === '' ? e.name : path.join(rel, e.name);
      if (e.isDirectory()) walk(r);
      else if (e.isFile() && r !== MANIFEST_NAME) out.push(r);
    }
  };
  if (fs.existsSync(root)) walk('');
  return out.sort();
}

export function describeFiles(root: string): ManifestFile[] {
  return listFiles(root).map((rel) => {
    const abs = path.join(root, rel);
    return { path: rel, size: fs.statSync(abs).size, sha256: sha256File(abs) };
  });
}

export function writeManifest(dir: string, m: Manifest): void {
  const file = path.join(dir, MANIFEST_NAME);
  fs.writeFileSync(file, `${JSON.stringify(m, null, 2)}\n`, { mode: 0o600 });
  fs.chmodSync(file, 0o600);
}

export function readManifest(dir: string): Manifest {
  const file = path.join(dir, MANIFEST_NAME);
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    throw new Error(`manifest.json을 읽을 수 없습니다: ${file}`);
  }
  const m = raw as Partial<Manifest>;
  if (
    !m ||
    typeof m.kind !== 'string' ||
    typeof m.createdAt !== 'string' ||
    !Array.isArray(m.files)
  ) {
    throw new Error(`manifest.json 형식이 올바르지 않습니다: ${file}`);
  }
  return m as Manifest;
}

/**
 * `src`를 `dest`로 복사한다. `prev`(직전 스냅샷)에 같은 크기·수정 시각의 파일이 있으면 복사 대신
 * 하드링크한다(`rsync --link-dest` 동등). 다른 파일시스템이면 복사로 대신한다.
 */
export function copyTreeIncremental(src: string, dest: string, prev: string | null): void {
  mkPrivateDir(dest);
  const walk = (rel: string): void => {
    const s = path.join(src, rel);
    const d = path.join(dest, rel);
    mkPrivateDir(d);
    for (const e of fs.readdirSync(s, { withFileTypes: true })) {
      const r = path.join(rel, e.name);
      if (e.isDirectory()) {
        walk(r);
        continue;
      }
      if (!e.isFile()) continue;
      const sf = path.join(src, r);
      const df = path.join(dest, r);
      const st = fs.statSync(sf);
      if (prev) {
        const pf = path.join(prev, r);
        try {
          const ps = fs.statSync(pf);
          if (ps.size === st.size && Math.abs(ps.mtimeMs - st.mtimeMs) < 2) {
            fs.linkSync(pf, df);
            continue;
          }
        } catch {
          // 직전 스냅샷에 없거나 링크 불가 → 복사
        }
      }
      fs.copyFileSync(sf, df);
      fs.chmodSync(df, 0o600);
      fs.utimesSync(df, st.atime, st.mtime);
    }
  };
  walk('');
}

export function dirSize(root: string): number {
  return listFiles(root).reduce((n, rel) => n + fs.statSync(path.join(root, rel)).size, 0);
}
