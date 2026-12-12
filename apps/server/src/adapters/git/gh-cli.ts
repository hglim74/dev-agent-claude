import { spawn } from 'node:child_process';
import { NETWORK_TIMEOUT_MS, type GitCli, type GitResult } from './git-cli.js';

// 09 2절(GP-1·2·4)·10절: `gh`는 서버가 셸 없이 인자 배열로 실행한다. 토큰·키는 저장하지 않고 실행 계정의 로그인을 쓴다.

export interface GhRunOptions {
  input?: string;
  timeoutMs?: number;
  allowFailure?: boolean;
}

export interface GhCommandRecord {
  cwd: string;
  args: readonly string[];
  result: GitResult;
}

export class GhError extends Error {
  constructor(
    message: string,
    readonly args: readonly string[],
    readonly result: GitResult,
  ) {
    super(message);
    this.name = 'GhError';
  }
}

/** GP-2: `gh pr merge --admin`은 쓰지 않는다. 11절: `--squash`·`--rebase`·`--delete-branch`도 쓰지 않는다. */
export function forbiddenGhUsage(args: readonly string[]): string | null {
  if (args[0] === 'pr' && args[1] === 'merge') {
    for (const f of ['--admin', '--squash', '--rebase', '--delete-branch', '-s', '-r', '-d']) {
      if (args.includes(f)) return `pr merge ${f}`;
    }
  }
  return null;
}

export interface GhCli {
  run(cwd: string, args: readonly string[], opts?: GhRunOptions): Promise<GitResult>;
}

export interface SystemGhCliOptions {
  onCommand?(rec: GhCommandRecord): void;
  baseEnv?: Record<string, string>;
}

export class SystemGhCli implements GhCli {
  constructor(private readonly o: SystemGhCliOptions = {}) {}

  private env(): Record<string, string> {
    const base: Record<string, string> = {};
    for (const k of ['PATH', 'HOME', 'LANG', 'LC_ALL', 'TMPDIR', 'XDG_CONFIG_HOME']) {
      const v = process.env[k];
      if (v !== undefined) base[k] = v;
    }
    return {
      ...base,
      ...this.o.baseEnv,
      GH_PROMPT_DISABLED: '1', // GP-4
      GIT_TERMINAL_PROMPT: '0',
      GIT_SSH_COMMAND: 'ssh -o BatchMode=yes',
      NO_COLOR: '1',
    };
  }

  async run(cwd: string, args: readonly string[], opts: GhRunOptions = {}): Promise<GitResult> {
    const bad = forbiddenGhUsage(args);
    if (bad) {
      const result: GitResult = {
        code: 126,
        stdout: '',
        stderr: `금지된 명령: ${bad}`,
        timedOut: false,
      };
      throw new GhError(`금지된 gh 명령입니다: ${bad}`, args, result);
    }
    const timeoutMs = opts.timeoutMs ?? NETWORK_TIMEOUT_MS;
    const result = await new Promise<GitResult>((resolve) => {
      const child = spawn('gh', [...args], {
        cwd,
        env: this.env(),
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
      /* 기록 실패가 gh 실행을 바꾸지 않는다 */
    }
    if (result.code !== 0 && !opts.allowFailure) {
      throw new GhError(
        `gh ${args.join(' ')} 실패(${result.code}): ${result.stderr.trim().slice(0, 500)}`,
        args,
        result,
      );
    }
    return result;
  }
}

// ───────── 인증·저장소 (10절) ─────────

export async function ghAuthStatus(
  gh: GhCli,
  cwd: string,
): Promise<{ ok: boolean; message: string }> {
  const r = await gh.run(cwd, ['auth', 'status'], { allowFailure: true });
  const text = `${r.stdout}\n${r.stderr}`.trim();
  return r.code === 0
    ? { ok: true, message: text }
    : { ok: false, message: 'GitHub 인증 필요: `gh auth login`을 실행하세요.' };
}

/** 토큰이 들어간 원격 URL(`https://<토큰>@github.com/…`)은 등록을 거부한다(10.2절). */
export function remoteUrlHasCredentials(url: string): boolean {
  return /^https?:\/\/[^/@\s]+@/i.test(url.trim());
}

export interface GithubRepoRef {
  host: string;
  owner: string;
  repo: string;
}

/** `https://github.com/o/r(.git)` 또는 `git@github.com:o/r(.git)` → 참조. 그 밖의 형식은 null */
export function parseRemoteUrl(url: string): GithubRepoRef | null {
  const u = url.trim();
  let m = /^https?:\/\/(?:[^/@\s]+@)?([^/\s]+)\/([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/.exec(u);
  if (!m) m = /^(?:ssh:\/\/)?git@([^:/\s]+)[:/]([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/.exec(u);
  if (!m) return null;
  return { host: m[1] as string, owner: m[2] as string, repo: m[3] as string };
}

export interface RepoView {
  defaultBranch: string | null;
  viewerPermission: string;
  mergeCommitAllowed: boolean;
}

export const WRITABLE_PERMISSIONS = ['WRITE', 'MAINTAIN', 'ADMIN'] as const;

export function parseRepoView(stdout: string): RepoView | null {
  try {
    const j = JSON.parse(stdout) as {
      defaultBranchRef?: { name?: string } | null;
      viewerPermission?: string;
      mergeCommitAllowed?: boolean;
    };
    return {
      defaultBranch: j.defaultBranchRef?.name ?? null,
      viewerPermission: String(j.viewerPermission ?? ''),
      mergeCommitAllowed: j.mergeCommitAllowed !== false,
    };
  } catch {
    return null;
  }
}

export type ConnectResult =
  | { ok: true; github: boolean; view?: RepoView; protectedDefault?: boolean }
  | { ok: false; reason: ConnectFailure; message: string };
export type ConnectFailure =
  | 'no_remote'
  | 'credentials_in_url'
  | 'unreachable'
  | 'no_permission'
  | 'unrelated_history'
  | 'view_failed';

/**
 * 10.1절 연결 점검: 토큰 URL 거부 → `git ls-remote` → (github.com이면) `gh repo view` 권한 →
 * 기존 원격에 commit이 있으면 로컬과 공통 이력이 있어야 한다. 저장하지 않고 판정만 돌려준다.
 */
export async function checkRemoteConnection(
  git: GitCli,
  gh: GhCli,
  cwd: string,
  defaultBranch: string,
): Promise<ConnectResult> {
  const urlR = await git.run(cwd, ['remote', 'get-url', 'origin'], { allowFailure: true });
  if (urlR.code !== 0)
    return { ok: false, reason: 'no_remote', message: '`origin`이 등록되어 있지 않습니다.' };
  const url = urlR.stdout.trim();
  if (remoteUrlHasCredentials(url)) {
    return {
      ok: false,
      reason: 'credentials_in_url',
      message:
        '토큰이 포함된 원격 URL은 등록할 수 없습니다. `gh auth setup-git` 또는 SSH 키를 쓰세요.',
    };
  }
  const ls = await git.run(cwd, ['ls-remote', 'origin'], { allowFailure: true });
  if (ls.code !== 0) {
    return {
      ok: false,
      reason: 'unreachable',
      message: `원격에 접근할 수 없습니다: ${ls.stderr.trim().slice(0, 300)}`,
    };
  }
  // 원격에 commit이 있고 로컬과 공통 이력이 없으면 거부
  if (ls.stdout.trim() !== '') {
    const fetched = await git.run(cwd, ['fetch', 'origin'], { allowFailure: true });
    if (fetched.code !== 0) {
      return {
        ok: false,
        reason: 'unreachable',
        message: `fetch 실패: ${fetched.stderr.trim().slice(0, 300)}`,
      };
    }
    const remoteRef = await git.run(
      cwd,
      ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${defaultBranch}`],
      {
        allowFailure: true,
      },
    );
    if (remoteRef.code === 0) {
      const mb = await git.run(
        cwd,
        ['merge-base', 'HEAD', `refs/remotes/origin/${defaultBranch}`],
        {
          allowFailure: true,
        },
      );
      if (mb.code !== 0) {
        return {
          ok: false,
          reason: 'unrelated_history',
          message: '원격에 로컬과 공통 이력이 없는 commit이 있어 연결할 수 없습니다.',
        };
      }
    }
  }
  const ref = parseRemoteUrl(url);
  if (!ref || ref.host !== 'github.com') return { ok: true, github: false };
  const v = await gh.run(
    cwd,
    [
      'repo',
      'view',
      `${ref.owner}/${ref.repo}`,
      '--json',
      'defaultBranchRef,viewerPermission,mergeCommitAllowed',
    ],
    { allowFailure: true },
  );
  const view = v.code === 0 ? parseRepoView(v.stdout) : null;
  if (!view) {
    return {
      ok: false,
      reason: 'view_failed',
      message: `저장소 정보를 조회하지 못했습니다: ${v.stderr.trim().slice(0, 300)}`,
    };
  }
  if (!(WRITABLE_PERMISSIONS as readonly string[]).includes(view.viewerPermission)) {
    return {
      ok: false,
      reason: 'no_permission',
      message: `저장소 쓰기 권한이 없습니다(현재 ${view.viewerPermission || '알 수 없음'}).`,
    };
  }
  const prot = await gh.run(
    cwd,
    ['api', `repos/${ref.owner}/${ref.repo}/branches/${defaultBranch}`, '--jq', '.protected'],
    {
      allowFailure: true,
    },
  );
  return {
    ok: true,
    github: true,
    view,
    protectedDefault: prot.code === 0 && prot.stdout.trim() === 'true',
  };
}

export interface CreateRepoInput {
  /** `<이름>` 또는 `<owner>/<이름>` */
  name: string;
  visibility: 'private' | 'public';
  /** 로컬 저장소 폴더 */
  sourceDir: string;
}

/** 03 4.2절 4단계: 저장소 생성과 `origin` 연결. push는 호출자가 별도로 한다(SEC-25). */
export async function createGithubRepo(
  gh: GhCli,
  input: CreateRepoInput,
): Promise<{ ok: true } | { ok: false; message: string }> {
  const r = await gh.run(
    input.sourceDir,
    [
      'repo',
      'create',
      input.name,
      `--${input.visibility}`,
      '--source',
      input.sourceDir,
      '--remote',
      'origin',
    ],
    { allowFailure: true },
  );
  return r.code === 0 ? { ok: true } : { ok: false, message: r.stderr.trim().slice(0, 500) };
}

// ───────── PR (11절 — 호출만 제공) ─────────

export interface PrView {
  state: string;
  mergeStateStatus?: string;
  reviewDecision?: string | null;
  statusCheckRollup?: unknown;
}

export async function prView(gh: GhCli, cwd: string, number: number): Promise<PrView | null> {
  const r = await gh.run(
    cwd,
    [
      'pr',
      'view',
      String(number),
      '--json',
      'state,mergeStateStatus,reviewDecision,statusCheckRollup',
    ],
    { allowFailure: true },
  );
  if (r.code !== 0) return null;
  try {
    return JSON.parse(r.stdout) as PrView;
  } catch {
    return null;
  }
}

export async function prClose(gh: GhCli, cwd: string, number: number): Promise<boolean> {
  return (await gh.run(cwd, ['pr', 'close', String(number)], { allowFailure: true })).code === 0;
}
