import { open, stat, unlink } from 'node:fs/promises';
import path from 'node:path';

// 20 8.2절: 디스크가 가득 차 기록이 ENOSPC로 실패하는 경우에 대비해 `<dataRoot>/cleanup-reserve`(200MB 예약 파일)를 둔다.
// 이때만 예약 파일을 지워 기록 공간을 만들고, `D ≥ targetGb`가 되면 다시 만든다.

export class CleanupReserve {
  readonly file: string;
  constructor(
    dataRoot: string,
    private readonly bytes: number,
  ) {
    this.file = path.join(dataRoot, 'cleanup-reserve');
  }

  async exists(): Promise<boolean> {
    try {
      return (await stat(this.file)).size >= this.bytes;
    } catch {
      return false;
    }
  }

  /** 없으면 만든다(공간을 실제로 차지하도록 0 바이트를 쓴다). 쓰기에 실패하면 지우고 false */
  async ensure(): Promise<boolean> {
    if (this.bytes <= 0 || (await this.exists())) return true;
    const fh = await open(this.file, 'w', 0o600);
    try {
      const chunk = Buffer.alloc(Math.min(this.bytes, 1 << 20));
      for (let left = this.bytes; left > 0; left -= chunk.length) {
        await fh.write(chunk, 0, Math.min(chunk.length, left));
      }
      return true;
    } catch {
      await unlink(this.file).catch(() => undefined);
      return false;
    } finally {
      await fh.close();
    }
  }

  /** 예약 파일을 지워 공간을 만든다. 지웠으면 true */
  async release(): Promise<boolean> {
    try {
      await unlink(this.file);
      return true;
    } catch {
      return false;
    }
  }
}

export function isDiskFullError(e: unknown): boolean {
  const code = (e as { code?: string } | null)?.code;
  return code === 'SQLITE_FULL' || code === 'ENOSPC';
}
