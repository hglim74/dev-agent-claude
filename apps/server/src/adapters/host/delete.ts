import { execFile } from 'node:child_process';
import { rm } from 'node:fs/promises';

// 20 2절·4절: 삭제는 한 번에 1개, `ionice -c3 nice -n 19 rm -rf --one-file-system -- <절대 경로>`를 셸 없이 인자 배열로 실행한다.

export interface DeleteResult {
  ok: boolean;
  /** 실패 시 stderr 요약(1줄) */
  error?: string;
}

export interface Deleter {
  remove(absPath: string): Promise<DeleteResult>;
}

function run(cmd: string, args: string[]): Promise<{ code: number | 'ENOENT'; stderr: string }> {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: 60 * 60_000 }, (err, _out, stderr) => {
      if (!err) return resolve({ code: 0, stderr: '' });
      const e = err as NodeJS.ErrnoException & { code?: string | number };
      if (e.code === 'ENOENT') return resolve({ code: 'ENOENT', stderr: '' });
      resolve({
        code: typeof e.code === 'number' ? e.code : 1,
        stderr: String(stderr ?? e.message),
      });
    });
  });
}

/** 운영: `rm`은 한 번에 1개만 돌도록 호출자가 직렬화한다(`CleanupRunner`). */
export class SystemDeleter implements Deleter {
  async remove(absPath: string): Promise<DeleteResult> {
    if (!absPath.startsWith('/') || absPath === '/' || absPath.includes('\0')) {
      return { ok: false, error: '절대 경로가 아닙니다.' };
    }
    const rmArgs = ['-rf', '--one-file-system', '--', absPath];
    let r = await run('ionice', ['-c3', 'nice', '-n', '19', 'rm', ...rmArgs]);
    if (r.code === 'ENOENT') r = await run('nice', ['-n', '19', 'rm', ...rmArgs]);
    if (r.code === 'ENOENT') r = await run('rm', rmArgs);
    return r.code === 0
      ? { ok: true }
      : { ok: false, error: r.stderr.trim().split('\n')[0] ?? 'rm 실패' };
  }
}

/** 시험용: 실제 `rm` 대신 `fs.rm`(호출 기록과 실패 주입). 경로는 호출자가 FsRoot 안으로만 넘긴다. */
export class FsDeleter implements Deleter {
  readonly removed: string[] = [];
  failFor = new Set<string>();
  async remove(absPath: string): Promise<DeleteResult> {
    if (this.failFor.has(absPath)) return { ok: false, error: 'Permission denied' };
    try {
      await rm(absPath, { recursive: true, force: true });
      this.removed.push(absPath);
      return { ok: true };
    } catch (e) {
      return { ok: false, error: (e as Error).message };
    }
  }
}
