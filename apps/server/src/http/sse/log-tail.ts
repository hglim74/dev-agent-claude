import fs from 'node:fs/promises';

// 로그 파일을 바이트 위치 기준으로 읽는다(12 10.3절). 줄바꿈으로 끝난 줄만 내보내므로
// 쓰는 도중의 반쪽 줄을 보내지 않고, 위치는 항상 줄 경계다. 실행이 끝났으면 마지막 반쪽 줄도 내보낸다.

export interface TailLine {
  text: string;
  /** 이 줄 다음 바이트 위치(SSE `id`) */
  end: number;
}

/** 한 번에 읽는 최대 바이트 */
export const READ_CHUNK_BYTES = 256 * 1024;
/** 꼬리 시작점을 찾을 때 거꾸로 읽는 최대 바이트 */
const TAIL_SCAN_MAX = 8 * 1024 * 1024;

async function readRange(file: string, start: number, length: number): Promise<Buffer> {
  const fh = await fs.open(file, 'r');
  try {
    const buf = Buffer.alloc(length);
    const { bytesRead } = await fh.read(buf, 0, length, start);
    return buf.subarray(0, bytesRead);
  } finally {
    await fh.close();
  }
}

export async function fileSize(file: string): Promise<number | null> {
  try {
    return (await fs.stat(file)).size;
  } catch {
    return null;
  }
}

/** `from` 위치부터 완성된 줄들을 읽는다. `flushPartial`이면 끝의 반쪽 줄도 포함한다. */
export async function readLinesFrom(
  file: string,
  from: number,
  flushPartial: boolean,
): Promise<{ lines: TailLine[]; position: number }> {
  const size = await fileSize(file);
  if (size === null || size <= from) return { lines: [], position: from };
  const buf = await readRange(file, from, Math.min(READ_CHUNK_BYTES, size - from));
  const lines: TailLine[] = [];
  let pos = 0;
  for (;;) {
    const nl = buf.indexOf(0x0a, pos);
    if (nl < 0) break;
    lines.push({
      text: buf.subarray(pos, nl).toString('utf8').replace(/\r$/, ''),
      end: from + nl + 1,
    });
    pos = nl + 1;
  }
  const readEnd = from + buf.length;
  if (flushPartial && pos < buf.length && readEnd >= size) {
    lines.push({ text: buf.subarray(pos).toString('utf8'), end: readEnd });
    pos = buf.length;
  } else if (pos === 0 && buf.length >= READ_CHUNK_BYTES) {
    // 줄 하나가 청크보다 길다: 그대로 한 줄로 내보내 진행이 멈추지 않게 한다.
    lines.push({ text: buf.toString('utf8'), end: readEnd });
    pos = buf.length;
  }
  return { lines, position: from + pos };
}

/** 마지막 `count`줄이 시작하는 줄 경계 위치. 파일이 짧으면 0. */
export async function tailStart(file: string, count: number): Promise<number> {
  const size = await fileSize(file);
  if (size === null || size === 0) return 0;
  let end = size;
  let seen = 0;
  const floor = Math.max(0, size - TAIL_SCAN_MAX);
  while (end > floor) {
    const start = Math.max(floor, end - READ_CHUNK_BYTES);
    const buf = await readRange(file, start, end - start);
    for (let i = buf.length - 1; i >= 0; i--) {
      if (buf[i] !== 0x0a) continue;
      // 파일 맨 끝의 개행은 줄 끝이므로 센 줄에 포함하지 않는다.
      if (start + i === size - 1) continue;
      seen += 1;
      if (seen >= count) return start + i + 1;
    }
    end = start;
  }
  return floor === 0 ? 0 : floor; // 상한까지 읽고도 모자라면 거기서 시작(반쪽 줄은 호출자가 건너뜀)
}
