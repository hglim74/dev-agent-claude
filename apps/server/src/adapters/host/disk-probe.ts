import { statfs } from 'node:fs/promises';

// TP-3: 디스크 여유 D는 DiskProbe로 주입한다.

export interface DiskProbe {
  /** path가 속한 파일시스템의 여유 공간(바이트) */
  freeBytes(path: string): Promise<number>;
}

export class SystemDiskProbe implements DiskProbe {
  async freeBytes(path: string): Promise<number> {
    const s = await statfs(path);
    return s.bavail * s.bsize;
  }
}

/** 시험용: 경로 접두어별로 여유 공간을 지정한다(가장 긴 접두어 우선). 기본값은 default. */
export class FakeDiskProbe implements DiskProbe {
  private readonly byPrefix = new Map<string, number>();

  constructor(private defaultFree: number) {}

  setDefault(bytes: number): void {
    this.defaultFree = bytes;
  }

  set(prefix: string, bytes: number): void {
    this.byPrefix.set(prefix, bytes);
  }

  freeBytes(path: string): Promise<number> {
    let best = '';
    for (const prefix of this.byPrefix.keys()) {
      if ((path === prefix || path.startsWith(prefix + '/')) && prefix.length > best.length) {
        best = prefix;
      }
    }
    return Promise.resolve(best ? this.byPrefix.get(best)! : this.defaultFree);
  }
}
