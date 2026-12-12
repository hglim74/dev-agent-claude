import type { Dirent } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';

// 14 3절: 로그 파일 읽기 도우미. 다음 날 gzip(`.gz`)된 파일도 같은 이름으로 다룬다("gzip 파일은 서버가 풀어서 준다").

/** `<dataRoot>` 안쪽 경로만 허용한다(DB 값이 오염돼도 임의 파일을 내보내지 않음). 상대 경로는 dataRoot 기준. */
export function resolveInsideData(dataRoot: string, p: string): string | null {
  const root = path.resolve(dataRoot);
  const abs = path.resolve(root, p);
  const rel = path.relative(root, abs);
  return rel === '' || rel.startsWith('..') || path.isAbsolute(rel) ? null : abs;
}

export interface FoundFile {
  path: string;
  gz: boolean;
  size: number;
}

/** `file` 또는 `file.gz` 중 있는 쪽 */
export async function findLogFile(file: string): Promise<FoundFile | null> {
  for (const [p, gz] of [
    [file, false],
    [`${file}.gz`, true],
  ] as const) {
    try {
      const st = await fs.stat(p);
      if (st.isFile()) return { path: p, gz, size: st.size };
    } catch {
      /* 다음 후보 */
    }
  }
  return null;
}

/** 파일 전체를 읽는다(gzip이면 푼다). `maxBytes`를 넘는 푼 결과는 앞부분만 돌려준다. */
export async function readLogText(found: FoundFile, maxBytes?: number): Promise<Buffer> {
  const raw = await fs.readFile(found.path);
  const data = found.gz ? zlib.gunzipSync(raw) : raw;
  return maxBytes !== undefined && data.length > maxBytes ? data.subarray(0, maxBytes) : data;
}

export interface TreeStat {
  bytes: number;
  files: number;
}

/** 폴더 안 일반 파일의 합계(링크는 따라가지 않음) */
export async function dirSize(dir: string): Promise<TreeStat> {
  const out: TreeStat = { bytes: 0, files: 0 };
  let entries: Dirent[];
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      const s = await dirSize(p);
      out.bytes += s.bytes;
      out.files += s.files;
    } else if (e.isFile()) {
      const st = await fs.stat(p).catch(() => null);
      if (st) {
        out.bytes += st.size;
        out.files += 1;
      }
    }
  }
  return out;
}
