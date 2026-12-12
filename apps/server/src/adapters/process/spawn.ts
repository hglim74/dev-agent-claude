import { spawn as nodeSpawn } from 'node:child_process';
import type { ProcessTable } from '../host/process-table.js';

// 08 4.3·4.5절: 외부 프로세스는 셸을 거치지 않고 인자 배열로, 새 프로세스 그룹(detached)으로 띄운다.
// PID·PGID·시작 시각(`/proc/<pid>/stat`)은 spawn 직후 돌려줘 호출자가 DB에 기록한다(INH-31).
// 시험은 FakeSpawner로 바꾼다.

export type Signal = 'SIGTERM' | 'SIGKILL';
/** 08 4.5절: SIGTERM 뒤 SIGKILL까지 기다리는 시간 */
export const TERM_GRACE_MS = 20_000;

export interface SpawnRequest {
  command: string;
  args: readonly string[];
  cwd: string;
  /** 허용 목록으로 만든 환경 변수 전체(부모 환경은 상속하지 않는다) */
  env: Record<string, string>;
  /** stdin에 쓰고 닫는다 */
  stdin: string;
  onStdout(chunk: string): void;
  onStderr(chunk: string): void;
}

export interface ExitInfo {
  code: number | null;
  signal: string | null;
}

export interface SpawnedProcess {
  pid: number;
  pgid: number;
  startTicks: number | null;
  /** 프로세스 그룹에 신호. 그룹이 이미 없으면 false */
  kill(signal: Signal): boolean;
  /** 프로세스가 끝나고 stdout·stderr 전달이 끝나면 이행 */
  exited: Promise<ExitInfo>;
}

export interface Spawner {
  spawn(req: SpawnRequest): Promise<SpawnedProcess>;
}

export class SystemSpawner implements Spawner {
  constructor(private readonly table: ProcessTable) {}

  async spawn(req: SpawnRequest): Promise<SpawnedProcess> {
    const child = nodeSpawn(req.command, [...req.args], {
      cwd: req.cwd,
      env: req.env,
      detached: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
    });
    await new Promise<void>((resolve, reject) => {
      child.once('spawn', () => resolve());
      child.once('error', reject);
    });
    const pid = child.pid as number;
    child.stdout.setEncoding('utf8').on('data', (c: string) => req.onStdout(c));
    child.stderr.setEncoding('utf8').on('data', (c: string) => req.onStderr(c));
    // 자식이 stdin을 읽기 전에 끝나면 EPIPE가 나므로 오류는 무시한다(종료 코드로 판단).
    child.stdin.on('error', () => {});
    child.stdin.end(req.stdin);
    const exited = new Promise<ExitInfo>((resolve) => {
      // 'close'는 stdio가 모두 닫힌 뒤라 마지막 출력까지 전달된 상태다.
      child.once('close', (code, signal) => resolve({ code, signal }));
      child.once('error', () => resolve({ code: null, signal: null }));
    });
    const startTicks = await this.table.startTicks(pid);
    return {
      pid,
      pgid: pid,
      startTicks,
      kill: (signal) => this.table.killGroup(pid, signal),
      exited,
    };
  }
}

export interface FakeSpawnScript {
  stdout?: string[];
  stderr?: string[];
  exit?: ExitInfo;
  /** true면 스스로 끝나지 않는다(kill로만 종료). */
  hang?: boolean;
  /** SIGTERM을 무시한다(SIGKILL만 종료) */
  ignoreTerm?: boolean;
}

/** 시험용: 실제 프로세스 없이 시나리오대로 출력하고 끝나는 가짜. */
export class FakeSpawner implements Spawner {
  readonly requests: SpawnRequest[] = [];
  readonly signals: Signal[] = [];
  private seq = 0;
  constructor(private readonly scripts: FakeSpawnScript[] = []) {}

  push(script: FakeSpawnScript): void {
    this.scripts.push(script);
  }

  async spawn(req: SpawnRequest): Promise<SpawnedProcess> {
    this.requests.push(req);
    const script = this.scripts.shift() ?? {};
    const pid = 40_000 + ++this.seq;
    let done = false;
    let resolveExit!: (e: ExitInfo) => void;
    const exited = new Promise<ExitInfo>((r) => (resolveExit = r));
    const finish = (e: ExitInfo): void => {
      if (done) return;
      done = true;
      resolveExit(e);
    };
    queueMicrotask(() => {
      for (const c of script.stdout ?? []) req.onStdout(c);
      for (const c of script.stderr ?? []) req.onStderr(c);
      if (!script.hang) finish(script.exit ?? { code: 0, signal: null });
    });
    return {
      pid,
      pgid: pid,
      startTicks: 1000 + this.seq,
      kill: (signal) => {
        this.signals.push(signal);
        if (done) return false;
        if (signal === 'SIGTERM' && script.ignoreTerm) return true;
        finish({ code: null, signal });
        return true;
      },
      exited,
    };
  }
}
