import { readFile } from 'node:fs/promises';
import { isInside } from './fs-inspect.js';

// 20 7.3절: `/proc/self/mountinfo`에서 항목 안(또는 항목 자체)에 마운트 지점(bind mount 포함)이 있으면 건너뛴다.

function unescapeMount(s: string): string {
  return s.replace(/\\([0-7]{3})/g, (_m, o: string) => String.fromCharCode(parseInt(o, 8)));
}

export function parseMountPoints(mountinfo: string): string[] {
  const out: string[] = [];
  for (const line of mountinfo.split('\n')) {
    const f = line.split(' ');
    if (f.length > 4 && f[4]) out.push(unescapeMount(f[4]));
  }
  return out;
}

/** 항목 안에 있는 마운트 지점들(`/` 제외). 읽지 못하면 null(판단 불가 → 삭제하지 않음) */
export async function mountsInside(mountinfoPath: string, item: string): Promise<string[] | null> {
  let text: string;
  try {
    text = await readFile(mountinfoPath, 'utf8');
  } catch {
    return null;
  }
  return parseMountPoints(text).filter((m) => m !== '/' && isInside(item, m));
}
