import { spawn } from 'node:child_process';

// 09 2절(GP-1~GP-5): `git`은 서버가 셸 없이 인자 배열로 실행한다. 대화형 입력을 막고, 금지 명령은 실행 전에 거부한다.
// 시험은 실제 `git`을 로컬 bare 저장소와 함께 쓴다(별도 가짜 없음).

export const NETWORK_TIMEOUT_MS = 5 * 60_000;
const LOCAL_TIMEOUT_MS = 2 * 60_000;
const NETWORK_SUBCOMMANDS = new Set(['fetch', 'push', 'ls-remote', 'pull', 'clone']);

export interface GitResult {
  code: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export interface GitRunOptions {
  /** stdin으로 쓸 내용(commit 메시지 등) */
  input?: string;
  timeoutMs?: number;
  /** true면 종료 코드가 0이 아니어도 던지지 않는다 */
  allowFailure?: boolean;
  /** 추가 환경 변수(허용 목록 위에 덮어씀) */
  env?: Record<string, string>;
}

export interface GitCommandRecord {
  cwd: string;
  args: readonly string[];
  result: GitResult;
}

export class GitError extends Error {
  constructor(
    message: string,
    readonly args: readonly string[],
    readonly result: GitResult,
  ) {
    super(message);
    this.name = 'GitError';
  }
}

/** GP-2: 서버가 쓰지 않는 명령. 거부 사유 문자열 또는 null */
export function forbiddenGitUsage(args: readonly string[]): string | null {
  // `-c k=v`, `-C dir` 같은 전역 옵션을 건너뛰고 하위 명령을 찾는다.
  let i = 0;
  while (i < args.length) {
    const a = args[i] as string;
    if (a === '-c' || a === '-C') i += 2;
    else if (a.startsWith('-')) i += 1;
    else break;
  }
  const sub = args[i];
  const rest = args.slice(i + 1);
  const has = (...flags: string[]): boolean => rest.some((r) => flags.includes(r));
  switch (sub) {
    case 'push':
      return has('--force', '-f', '--force-with-lease', '--mirror') ? 'push --force' : null;
    case 'branch':
      return has('-D') ? 'branch -D' : null;
    case 'worktree':
      return rest[0] === 'remove' && has('--force', '-f') ? 'worktree remove --force' : null;
    case 'reset':
      return has('--hard') ? 'reset --hard' : null;
    case 'clean':
      return 'clean';
    case 'rebase':
      return 'rebase';
    case 'commit':
      if (has('--amend')) return 'commit --amend';
      if (has('--no-verify', '-n')) return 'commit --no-verify'; // GP-5
      return null;
    default:
      return null;
  }
}

export interface GitCli {
  /** `git -C <cwd> ...args`. 실패(종료 코드≠0)는 `allowFailure`가 아니면 GitError */
  run(cwd: string, args: readonly string[], opts?: GitRunOptions): Promise<GitResult>;
}

export interface SystemGitCliOptions {
  /** 실행 기록(command_runs 연결용). 실패해도 git 실행에는 영향이 없다. */
  onCommand?(rec: GitCommandRecord): void;
  /** 환경 변수의 기반(기본: PATH·HOME·LANG만) */
  baseEnv?: Record<string, string>;
}

export class SystemGitCli implements GitCli {
  constructor(private readonly o: SystemGitCliOptions = {}) {}

  private env(extra?: Record<string, string>): Record<string, string> {
    const base: Record<string, string> = {};
    for (const k of ['PATH', 'HOME', 'LANG', 'LC_ALL', 'TMPDIR']) {
      const v = process.env[k];
      if (v !== undefined) base[k] = v;
    }
    return {
      ...base,
      ...this.o.baseEnv,
      // GP-4: 대화형 입력 차단
      GIT_TERMINAL_PROMPT: '0',
      GIT_SSH_COMMAND: 'ssh -o BatchMode=yes',
      GH_PROMPT_DISABLED: '1',
      GIT_EDITOR: 'true',
      LC_MESSAGES: 'C',
      ...extra,
    };
  }

  async run(cwd: string, args: readonly string[], opts: GitRunOptions = {}): Promise<GitResult> {
    const bad = forbiddenGitUsage(args);
    if (bad) {
      const result: GitResult = {
        code: 126,
        stdout: '',
        stderr: `금지된 명령: ${bad}`,
        timedOut: false,
      };
      throw new GitError(`금지된 git 명령입니다: ${bad}`, args, result);
    }
    const sub = args.find((a) => !a.startsWith('-')) ?? '';
    const timeoutMs =
      opts.timeoutMs ?? (NETWORK_SUBCOMMANDS.has(sub) ? NETWORK_TIMEOUT_MS : LOCAL_TIMEOUT_MS);
    const result = await new Promise<GitResult>((resolve) => {
      const child = spawn('git', ['-C', cwd, ...args], {
        env: this.env(opts.env),
        stdio: ['pipe', 'pipe', 'pipe'],
        shell: false,
      });
      let stdout = '';
      let stderr = '';
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill('SIGKILL');
      }, timeoutMs);
      child.stdout.setEncoding('utf8').on('data', (c: string) => (stdout += c));
      child.stderr.setEncoding('utf8').on('data', (c: string) => (stderr += c));
      child.stdin.on('error', () => {});
      child.stdin.end(opts.input ?? '');
      child.once('error', (e) => {
        clearTimeout(timer);
        resolve({ code: 127, stdout, stderr: stderr + String(e.message), timedOut });
      });
      child.once('close', (code) => {
        clearTimeout(timer);
        resolve({ code: code ?? 1, stdout, stderr, timedOut });
      });
    });
    try {
      this.o.onCommand?.({ cwd, args, result });
    } catch {
      /* 기록 실패가 git 실행을 바꾸지 않는다 */
    }
    if (result.code !== 0 && !opts.allowFailure) {
      throw new GitError(
        `git ${args.join(' ')} 실패(${result.code}): ${result.stderr.trim().slice(0, 500)}`,
        args,
        result,
      );
    }
    return result;
  }
}
