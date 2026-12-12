import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import type { Spawner } from './spawn.js';

// 08 3.5절: 락 파일 검사·보유는 어댑터에서 `flock`으로 실행한다(자식 프로세스 spawn은 adapters/에서만 허용, 02 6.2절).

export type LockState = 'absent' | 'free' | 'busy';

/** 락 파일 하나의 상태를 비차단으로 확인한다. 파일을 만들거나 바꾸지 않는다. */
export interface LockProbe {
  probe(absPath: string): LockState;
}

/** `flock -n <file> true`: 종료 코드 0이면 잡을 수 있음(= 외부가 안 잡음), 1이면 누군가 잡고 있음. */
export class FlockProbe implements LockProbe {
  probe(absPath: string): LockState {
    if (!existsSync(absPath)) return 'absent';
    const r = spawnSync('flock', ['-n', absPath, 'true'], { stdio: 'ignore', timeout: 5000 });
    if (r.error) return 'free'; // flock 실행 불가·시간 초과는 작업을 막지 않는다.
    return r.status === 1 ? 'busy' : 'free';
  }
}

/** 시험용: 경로별 상태를 직접 지정한다. */
export class FakeLockProbe implements LockProbe {
  readonly states = new Map<string, LockState>();
  readonly probed: string[] = [];
  probe(absPath: string): LockState {
    this.probed.push(absPath);
    return this.states.get(absPath) ?? 'absent';
  }
}

export interface HeldLock {
  release(): void;
}

/** 락 파일을 잡고 있는 보조 프로세스. 이미 외부가 잡고 있으면 null */
export interface LockHolder {
  hold(absPath: string): Promise<HeldLock | null>;
}

/** `flock -n <file> sleep infinity`를 프로세스 그룹으로 띄워 서버가 잡는다. */
export class FlockHolder implements LockHolder {
  constructor(
    private readonly spawner: Spawner,
    private readonly env: Record<string, string> = {},
    private readonly settleMs = 200,
  ) {}

  async hold(absPath: string): Promise<HeldLock | null> {
    const proc = await this.spawner.spawn({
      command: 'flock',
      args: ['-n', absPath, 'sleep', 'infinity'],
      cwd: path.dirname(absPath),
      env: this.env,
      stdin: '',
      onStdout: () => {},
      onStderr: () => {},
    });
    // 잡지 못하면 flock이 곧바로 종료한다(코드 1).
    const early = await Promise.race([
      proc.exited,
      new Promise<null>((resolve) => setTimeout(() => resolve(null), this.settleMs)),
    ]);
    if (early) return null;
    return {
      release: () => {
        proc.kill('SIGTERM');
      },
    };
  }
}
