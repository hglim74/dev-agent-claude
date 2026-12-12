import { readFile } from 'node:fs/promises';

// 08 3.4절·02 8.3절: 잔존 프로세스 판별은 PID만으로 하지 않고 `/proc/<pid>/stat`의 시작 시각(22번째 필드)을
// 기록값과 비교한다(PID 재사용 방지, INH-31). 시험은 FakeProcessTable로 바꾼다.

export interface ProcessTable {
  /** 프로세스 시작 시각(clock ticks since boot). 프로세스가 없으면 null */
  startTicks(pid: number): Promise<number | null>;
  /** 프로세스 그룹에 신호를 보낸다. 그룹이 이미 없으면 false */
  killGroup(pgid: number, signal: 'SIGTERM' | 'SIGKILL'): boolean;
  /** 프로세스 그룹에 살아 있는 프로세스가 있는가 */
  groupAlive(pgid: number): boolean;
}

/** `/proc/<pid>/stat` 한 줄에서 시작 시각(22번째 필드)을 읽는다. `comm`은 괄호 안에 공백이 있을 수 있다. */
export function parseStartTicks(stat: string): number | null {
  const end = stat.lastIndexOf(')');
  if (end < 0) return null;
  const rest = stat
    .slice(end + 1)
    .trim()
    .split(/\s+/);
  // `)` 뒤 첫 필드가 3번째(state)이므로 22번째 필드는 인덱스 19
  const v = Number(rest[19]);
  return Number.isInteger(v) && v >= 0 ? v : null;
}

export class SystemProcessTable implements ProcessTable {
  async startTicks(pid: number): Promise<number | null> {
    try {
      return parseStartTicks(await readFile(`/proc/${pid}/stat`, 'utf8'));
    } catch {
      return null;
    }
  }

  killGroup(pgid: number, signal: 'SIGTERM' | 'SIGKILL'): boolean {
    if (!Number.isInteger(pgid) || pgid <= 1) return false;
    try {
      process.kill(-pgid, signal);
      return true;
    } catch {
      return false;
    }
  }

  groupAlive(pgid: number): boolean {
    if (!Number.isInteger(pgid) || pgid <= 1) return false;
    try {
      process.kill(-pgid, 0);
      return true;
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === 'EPERM';
    }
  }
}

/** 시험용: 살아 있는 프로세스·그룹을 직접 지정한다. */
export class FakeProcessTable implements ProcessTable {
  readonly procs = new Map<number, { startTicks: number; pgid: number }>();
  readonly signals: { pgid: number; signal: string }[] = [];
  /** SIGTERM에 반응하지 않는 그룹(SIGKILL만 종료) */
  readonly ignoreTerm = new Set<number>();

  add(pid: number, pgid: number, startTicks: number): void {
    this.procs.set(pid, { startTicks, pgid });
  }

  async startTicks(pid: number): Promise<number | null> {
    return this.procs.get(pid)?.startTicks ?? null;
  }

  killGroup(pgid: number, signal: 'SIGTERM' | 'SIGKILL'): boolean {
    this.signals.push({ pgid, signal });
    if (!this.groupAlive(pgid)) return false;
    if (signal === 'SIGTERM' && this.ignoreTerm.has(pgid)) return true;
    for (const [pid, p] of this.procs) if (p.pgid === pgid) this.procs.delete(pid);
    return true;
  }

  groupAlive(pgid: number): boolean {
    return [...this.procs.values()].some((p) => p.pgid === pgid);
  }
}
