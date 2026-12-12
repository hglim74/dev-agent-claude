import { readFile, readdir, readlink } from 'node:fs/promises';
import path from 'node:path';
import { isInside } from './fs-inspect.js';

// 20 3.2절 P1: `/proc/<pid>/`의 `cwd`·`exe`·`fd/*`·`maps`가 항목 안을 가리키면 사용 중이다.
// 다른 계정의 프로세스는 읽을 수 없으므로 권한 도우미의 `open-paths`가 보완한다(`Protector`).

export interface InUse {
  comm: string;
  pid: number;
}

export interface OpenPathsProbe {
  /** 항목 안(또는 항목 자체)을 쓰는 프로세스. 없으면 null */
  inUse(abs: string): Promise<InUse | null>;
  /** 실행 중인 프로세스 이름(`/proc/<pid>/comm`) 집합 */
  runningComms(): Promise<Set<string>>;
}

const DELETED = / \(deleted\)$/;

export class ProcOpenPaths implements OpenPathsProbe {
  constructor(private readonly procRoot = '/proc') {}

  private async pids(): Promise<number[]> {
    try {
      return (await readdir(this.procRoot)).filter((n) => /^[0-9]+$/.test(n)).map(Number);
    } catch {
      return [];
    }
  }

  private async comm(pid: number): Promise<string> {
    try {
      return (await readFile(path.join(this.procRoot, String(pid), 'comm'), 'utf8')).trim();
    } catch {
      return '?';
    }
  }

  async inUse(abs: string): Promise<InUse | null> {
    for (const pid of await this.pids()) {
      const base = path.join(this.procRoot, String(pid));
      const links: string[] = [];
      for (const name of ['cwd', 'exe']) {
        try {
          links.push(await readlink(path.join(base, name)));
        } catch {
          /* 다른 계정·종료된 프로세스 */
        }
      }
      try {
        for (const fd of await readdir(path.join(base, 'fd'))) {
          try {
            links.push(await readlink(path.join(base, 'fd', fd)));
          } catch {
            /* 닫힘 */
          }
        }
      } catch {
        /* 권한 없음 */
      }
      if (links.some((l) => l.startsWith('/') && isInside(abs, l.replace(DELETED, '')))) {
        return { comm: await this.comm(pid), pid };
      }
      try {
        const maps = await readFile(path.join(base, 'maps'), 'utf8');
        for (const line of maps.split('\n')) {
          const i = line.indexOf('/');
          if (i > 0 && isInside(abs, line.slice(i).replace(DELETED, '').trim())) {
            return { comm: await this.comm(pid), pid };
          }
        }
      } catch {
        /* 권한 없음 */
      }
    }
    return null;
  }

  async runningComms(): Promise<Set<string>> {
    const out = new Set<string>();
    for (const pid of await this.pids()) out.add(await this.comm(pid));
    return out;
  }
}

/** 시험용 */
export class FakeOpenPaths implements OpenPathsProbe {
  busy = new Map<string, InUse>();
  comms = new Set<string>();
  /** `inUse` 호출 때마다 실행(경합 주입) */
  onCheck?: (abs: string) => void;
  inUse(abs: string): Promise<InUse | null> {
    this.onCheck?.(abs);
    for (const [p, u] of this.busy) if (isInside(abs, p)) return Promise.resolve(u);
    return Promise.resolve(null);
  }
  runningComms(): Promise<Set<string>> {
    return Promise.resolve(this.comms);
  }
}
