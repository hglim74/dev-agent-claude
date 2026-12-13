import type { GitCli } from '../../adapters/git/index.js';
import type { CommitChanges, FileChange } from './versions.js';

// `git log`·`git diff`의 `--raw --numstat` 출력을 읽는다. 파일 경로는 `core.quotePath=false`로 받는다.

export interface LogFile extends FileChange {
  /** 새 쪽 blob(삭제는 null) */
  blobSha: string | null;
  added: number;
  deleted: number;
}

export interface LogCommit extends CommitChanges {
  subject: string;
  ticketKey: string | null;
  runId: string | null;
  action: string | null;
  restoreFrom: string | null;
  files: LogFile[];
}

const RS = '\x1e';
const US = '\x1f';
const FORMAT = [
  '%H',
  '%ct',
  '%s',
  '%(trailers:key=Ticket,valueonly)',
  '%(trailers:key=Run,valueonly)',
  '%(trailers:key=Spec-Action,valueonly)',
  '%(trailers:key=Restore-From,valueonly)',
]
  .join('%x1f');

const ZERO = /^0+$/;

/** `--raw --numstat` 본문 줄을 파일 변경 목록으로 */
export function parseRawNumstat(lines: readonly string[]): LogFile[] {
  const raws: Array<Omit<LogFile, 'added' | 'deleted'>> = [];
  const stats: Array<[number, number]> = [];
  for (const line of lines) {
    if (line.startsWith(':')) {
      const [meta = '', p1 = '', p2] = line.split('\t');
      const parts = meta.split(' ');
      const st = (parts[4] ?? 'M').charAt(0) as FileChange['status'];
      const blob = parts[3] ?? '';
      const renamed = (st === 'R' || st === 'C') && p2 !== undefined;
      raws.push({
        status: st,
        path: renamed ? (p2 as string) : p1,
        oldPath: renamed ? p1 : null,
        blobSha: st === 'D' || ZERO.test(blob) ? null : blob,
      });
    } else {
      const m = /^(\d+|-)\t(\d+|-)\t/.exec(line);
      if (m) stats.push([m[1] === '-' ? 0 : Number(m[1]), m[2] === '-' ? 0 : Number(m[2])]);
    }
  }
  return raws.map((r, i) => ({ ...r, added: stats[i]?.[0] ?? 0, deleted: stats[i]?.[1] ?? 0 }));
}

/** 새 commit부터 나온다. `args`는 `git log` 뒤에 붙는 개정·옵션·`-- 경로`이다. */
export async function readLog(
  git: GitCli,
  cwd: string,
  args: readonly string[],
): Promise<LogCommit[]> {
  const r = await git.run(
    cwd,
    [
      '-c',
      'core.quotePath=false',
      'log',
      '--no-color',
      '-M',
      '--raw',
      '--numstat',
      '--no-abbrev',
      `--format=${RS}${FORMAT}${US}`,
      ...args,
    ],
    { allowFailure: true },
  );
  if (r.code !== 0) return [];
  const out: LogCommit[] = [];
  for (const rec of r.stdout.split(RS).slice(1)) {
    const f = rec.split(US);
    const rest = (f[7] ?? '').split('\n');
    const one = (i: number): string | null => {
      const v = (f[i] ?? '').trim();
      return v === '' ? null : (v.split('\n')[0] as string).trim();
    };
    out.push({
      sha: f[0] as string,
      at: Number(f[1] ?? 0) * 1000,
      subject: f[2] ?? '',
      ticketKey: one(3),
      runId: one(4),
      action: one(5),
      restoreFrom: one(6),
      files: parseRawNumstat(rest),
    });
  }
  return out;
}
