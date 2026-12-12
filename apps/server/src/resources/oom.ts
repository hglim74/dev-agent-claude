import { readFile } from 'node:fs/promises';

// 16 2.12절 ERR-RES-3: 커널 OOM 종료는 서버가 SIGTERM을 먼저 받더라도 cgroup `memory.events`의 `oom_kill` 값이
// 기동 때보다 크면 "정상 종료 표시"를 남기지 않고 ERR-RST-2(예기치 않은 중단)로 처리한다. 이 모듈은 값을 읽고 대조한다.

/** `memory.events` 텍스트에서 `oom_kill` 횟수. 줄이 없거나 숫자가 아니면 null */
export function parseOomKill(text: string): number | null {
  const m = /^oom_kill\s+(\d+)\s*$/m.exec(text);
  return m ? Number(m[1]) : null;
}

/** `/proc/self/cgroup`(cgroup v2: `0::/path`)에서 이 프로세스의 `memory.events` 경로. 알 수 없으면 null */
export function memoryEventsPath(procSelfCgroup: string, root = '/sys/fs/cgroup'): string | null {
  const m = /^0::(\/.*)$/m.exec(procSelfCgroup);
  if (!m) return null;
  const rel = m[1] === '/' ? '' : m[1];
  return `${root}${rel}/memory.events`;
}

export interface OomIo {
  read(): Promise<string>;
}

export function systemOomIo(): OomIo {
  return {
    read: async () => {
      const path = memoryEventsPath(await readFile('/proc/self/cgroup', 'utf8'));
      if (!path) throw new Error('cgroup v2 경로를 알 수 없습니다.');
      return readFile(path, 'utf8');
    },
  };
}

export class OomWatcher {
  private baseline: number | null = null;

  constructor(private readonly io: OomIo = systemOomIo()) {}

  /** 기동 때 값을 기억한다. 읽지 못하면 이후 대조는 false(알 수 없음)다. */
  async mark(): Promise<void> {
    try {
      this.baseline = parseOomKill(await this.io.read());
    } catch {
      this.baseline = null;
    }
  }

  /** 기동 때보다 `oom_kill`이 늘었는가. 읽지 못하거나 기준이 없으면 false */
  async killedSinceMark(): Promise<boolean> {
    if (this.baseline === null) return false;
    try {
      const now = parseOomKill(await this.io.read());
      return now !== null && now > this.baseline;
    } catch {
      return false;
    }
  }
}
