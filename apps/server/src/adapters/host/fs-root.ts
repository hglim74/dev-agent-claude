import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

// NB-5·6: 정리·반영 시험의 모든 파일은 FsRoot 아래에만 둔다.

export interface FsRoot {
  readonly root: string;
  /** root 기준 상대 경로를 절대 경로로. root 밖으로 나가면 예외 */
  resolve(...rel: string[]): string;
  /** abs가 root 안(또는 root 자체)인지 */
  contains(abs: string): boolean;
}

function isInside(root: string, abs: string): boolean {
  const rel = path.relative(root, path.resolve(abs));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

abstract class BaseFsRoot implements FsRoot {
  constructor(readonly root: string) {}

  resolve(...rel: string[]): string {
    const abs = path.resolve(this.root, ...rel);
    if (!isInside(this.root, abs)) {
      throw new Error(`FsRoot 밖 경로입니다: ${abs}`);
    }
    return abs;
  }

  contains(abs: string): boolean {
    return isInside(this.root, abs);
  }
}

/** 실제 디스크의 임시 폴더(`/tmp/devserver-test-<난수>/`) */
export class DiskFsRoot extends BaseFsRoot {
  static async create(parent?: string, prefix = 'devserver-test-'): Promise<DiskFsRoot> {
    const base = await realpath(parent ?? tmpdir());
    const dir = await mkdtemp(path.join(base, prefix));
    return new DiskFsRoot(dir);
  }

  async dispose(): Promise<void> {
    await rm(this.root, { recursive: true, force: true });
  }
}

/** 메모리 구현: 파일 내용을 Map에 둔다(디스크를 건드리지 않는 시험용). */
export class MemoryFsRoot extends BaseFsRoot {
  private readonly files = new Map<string, string>();

  constructor(root = '/tmp/devserver-test-memory') {
    super(root);
  }

  write(rel: string, content: string): void {
    this.files.set(this.resolve(rel), content);
  }

  read(rel: string): string | undefined {
    return this.files.get(this.resolve(rel));
  }

  exists(rel: string): boolean {
    return this.files.has(this.resolve(rel));
  }

  remove(rel: string): boolean {
    return this.files.delete(this.resolve(rel));
  }

  list(): string[] {
    return [...this.files.keys()].sort();
  }
}
