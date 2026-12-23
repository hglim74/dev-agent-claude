import { lstatSync } from 'node:fs';
import path from 'node:path';
import { SandboxError } from './types.js';
import type { SandboxRunner, SandboxSpec, WrapInput, WrappedCommand } from './types.js';

// 11 5.2·SEC-18~21: `bwrap` 인자를 허용 목록 방식으로 만든다. `/` 전체를 마운트한 뒤 가리지 않는다.
// 마운트 순서가 곧 우선순위다(뒤의 마운트가 앞을 덮는다): 홈 tmpfs → 도구 → 작업 폴더 → `.git` 권한 조정.

const BWRAP = 'bwrap';

/** 시스템 최소 마운트: `/usr`와 usrmerge 심볼릭 링크(`/bin`·`/lib`·`/lib64`·`/sbin`) */
const SYMLINK_DIRS = ['bin', 'lib', 'lib64', 'sbin'] as const;

/** 샌드박스 안 PATH(도구는 `toolPaths`로 보이게 하고 PATH에는 기본 경로만 둔다) */
const BASE_PATH = '/usr/local/bin:/usr/bin:/bin';

const EXTRA_ENV_ALLOWED = new Set([
  'JAVA_HOME',
  'ANDROID_HOME',
  'ANDROID_SDK_ROOT',
  'HUSKY',
  'DEVSERVER_PORT_BASE',
  'DEVSERVER_PORT_COUNT',
  'PORT',
  'GRADLE_OPTS',
  'LANG',
  'LC_ALL',
  'TERM',
  'TZ',
]);
const GIT_ENV_RE = /^GIT_(AUTHOR|COMMITTER)_/;
/** 서버 프로세스의 비밀·내부 값이 새지 않게 막는 이름(SEC-20) */
const NEVER_ENV_RE =
  /^(SESSION_SECRET|DATA_ROOT|SYSTEM_REPO_PATH|NOTIFY_SOCKET|SSH_AUTH_SOCK|DBUS_.*)$/;

export interface BwrapRunnerOptions {
  /** `bwrap` 실행 파일(기본 PATH의 `bwrap`) */
  bwrapCommand?: string;
  /** 시험용: 심볼릭 링크 여부 판정(기본 실제 파일 시스템) */
  isSymlink?(p: string): boolean;
}

function defaultIsSymlink(p: string): boolean {
  try {
    return lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}

function isAbs(p: string): boolean {
  return path.isAbsolute(p) && path.normalize(p) === p;
}

function inside(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** SEC-20: 프로필별로 전달 가능한 환경 변수만 남긴다. */
export function filterSandboxEnv(
  profile: SandboxSpec['profile'],
  env: Readonly<Record<string, string>>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (NEVER_ENV_RE.test(k)) continue;
    if (/^(ANTHROPIC_|CLAUDE_)/.test(k)) {
      if (profile === 'P-AI') out[k] = v;
      continue;
    }
    if (k === 'GRADLE_USER_HOME' || k === 'PUB_CACHE' || k === 'npm_config_cache') continue; // 서버가 지정
    if (k === 'HOME' || k === 'PATH' || k === 'CLAUDE_CONFIG_DIR') continue;
    if (EXTRA_ENV_ALLOWED.has(k) || GIT_ENV_RE.test(k)) {
      if (GIT_ENV_RE.test(k) && profile !== 'P-GIT') continue;
      out[k] = v;
      continue;
    }
    if (profile === 'P-DEPLOY' && /^(KEYSTORE|SIGNING|ANDROID_KEY|STORE_|KEY_)/i.test(k))
      out[k] = v;
  }
  return out;
}

export class BwrapRunner implements SandboxRunner {
  readonly kind = 'bwrap' as const;
  private readonly bwrap: string;
  private readonly isSymlink: (p: string) => boolean;

  constructor(opts: BwrapRunnerOptions = {}) {
    this.bwrap = opts.bwrapCommand ?? BWRAP;
    this.isSymlink = opts.isSymlink ?? defaultIsSymlink;
  }

  wrap(input: WrapInput, spec: SandboxSpec): WrappedCommand {
    this.validate(input, spec);
    const a: string[] = [
      '--unshare-user',
      '--unshare-pid',
      '--unshare-ipc',
      '--unshare-uts',
      '--die-with-parent',
      '--new-session',
      '--cap-drop',
      'ALL',
      '--clearenv',
    ];
    if (spec.profile === 'P-GIT') a.push('--unshare-net');
    a.push('--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp', '--tmpfs', '/run');
    a.push('--tmpfs', spec.homeDir);

    // 시스템(읽기 전용)
    a.push('--ro-bind', '/usr', '/usr');
    for (const d of SYMLINK_DIRS) {
      if (this.isSymlink(`/${d}`)) a.push('--symlink', `usr/${d}`, `/${d}`);
      else a.push('--ro-bind-try', `/${d}`, `/${d}`);
    }
    a.push('--ro-bind-try', '/etc', '/etc');
    if (spec.profile !== 'P-GIT') {
      // `/etc/resolv.conf`가 가리키는 DNS 설정만 읽기(11 5.2절)
      a.push('--ro-bind-try', '/run/systemd/resolve', '/run/systemd/resolve');
    }
    for (const t of spec.toolPaths ?? []) a.push('--ro-bind-try', t, t);
    for (const t of spec.toolWritePaths ?? []) a.push('--bind-try', t, t);

    // 프로젝트 `.git`: worktree의 `.git` 파일이 가리키는 곳이라 같은 경로로 둔다.
    const gitDir = spec.projectGitDir;
    const gitRw = spec.profile === 'P-GIT';
    if (gitDir !== undefined) a.push(gitRw ? '--bind' : '--ro-bind', gitDir, gitDir);

    // 이번 작업 폴더(읽기·쓰기)
    a.push('--bind', spec.workDir, spec.workDir);
    // 프로젝트 폴더에서 직접 실행하는 작업은 폴더 안 `.git`을 읽기 전용으로 덮는다.
    const inWorkGit = path.join(spec.workDir, '.git');
    if (!gitRw) a.push('--ro-bind-try', inWorkGit, inWorkGit);
    if (gitRw) {
      // P-GIT도 `config`·`hooks/`·`info/`는 읽기 전용(hook·설정 주입 차단)
      // 작업 폴더 안 `.git`은 projectGitDir이 없을 때(프로젝트 폴더 직접 실행)만 폴더다. worktree에서는 파일이다.
      const bases = gitDir !== undefined ? [gitDir] : [inWorkGit];
      for (const base of bases) {
        for (const sub of ['config', 'hooks', 'info']) {
          const p = path.join(base, sub);
          a.push('--ro-bind-try', p, p);
        }
      }
    }
    for (const f of spec.maskFiles ?? []) a.push('--ro-bind-try', '/dev/null', f);

    if (spec.inputsDir !== undefined && spec.profile === 'P-AI') {
      a.push('--ro-bind', spec.inputsDir, spec.inputsDir);
    }
    if (spec.cacheDir !== undefined && spec.profile !== 'P-GIT') {
      a.push('--bind', spec.cacheDir, spec.cacheDir);
    }
    if (spec.claudeConfigDir !== undefined && spec.profile === 'P-AI') {
      a.push('--bind', spec.claudeConfigDir, spec.claudeConfigDir);
      const settings = path.join(spec.claudeConfigDir, 'settings.json');
      a.push('--ro-bind-try', settings, settings);
    }
    if (spec.uploadKeyDir !== undefined && spec.profile === 'P-DEPLOY') {
      a.push('--ro-bind', spec.uploadKeyDir, spec.uploadKeyDir);
    }

    // 환경 변수(SEC-20)
    const env = filterSandboxEnv(spec.profile, spec.env);
    env.HOME = spec.homeDir;
    env.PATH = [...(spec.pathDirs ?? []), BASE_PATH].join(':');
    if (spec.profile === 'P-AI' && spec.claudeConfigDir !== undefined) {
      env.CLAUDE_CONFIG_DIR = spec.claudeConfigDir;
    }
    if (spec.cacheDir !== undefined && spec.profile !== 'P-GIT') {
      env.GRADLE_USER_HOME = path.join(spec.cacheDir, 'gradle');
      env.PUB_CACHE = path.join(spec.cacheDir, 'pub');
      env.npm_config_cache = path.join(spec.cacheDir, 'npm');
    }
    env.HUSKY = '0'; // `.git`이 읽기 전용이거나 hook을 막으므로 모든 프로필에서 끈다
    for (const k of Object.keys(env).sort()) a.push('--setenv', k, env[k] as string);

    a.push('--chdir', input.cwd, '--', input.command, ...input.args);
    return { command: this.bwrap, args: a };
  }

  private validate(input: WrapInput, spec: SandboxSpec): void {
    const paths: [string, string | undefined][] = [
      ['workDir', spec.workDir],
      ['homeDir', spec.homeDir],
      ['projectGitDir', spec.projectGitDir],
      ['inputsDir', spec.inputsDir],
      ['cacheDir', spec.cacheDir],
      ['claudeConfigDir', spec.claudeConfigDir],
      ['uploadKeyDir', spec.uploadKeyDir],
    ];
    for (const [name, p] of paths) {
      if (p !== undefined && !isAbs(p))
        throw new SandboxError(`${name}은(는) 정규화된 절대 경로여야 합니다: ${p}`);
    }
    for (const t of spec.toolWritePaths ?? []) {
      if (!isAbs(t) || t === '/' || t === spec.homeDir) {
        throw new SandboxError(`쓰기 도구 경로가 올바르지 않습니다: ${t}`);
      }
    }
    if (spec.workDir === '/' || spec.workDir === spec.homeDir) {
      throw new SandboxError('작업 폴더로 `/`나 홈 전체를 쓸 수 없습니다.');
    }
    if (inside(spec.workDir, spec.homeDir) && spec.workDir !== spec.homeDir) {
      throw new SandboxError('작업 폴더가 홈을 포함할 수 없습니다.');
    }
    if (!inside(spec.workDir, input.cwd)) {
      throw new SandboxError(`작업 디렉터리가 작업 폴더 밖입니다: ${input.cwd}`);
    }
    for (const f of spec.maskFiles ?? []) {
      if (!inside(spec.workDir, f)) throw new SandboxError(`가릴 파일이 작업 폴더 밖입니다: ${f}`);
    }
    if (spec.profile === 'P-GIT' && input.command.length === 0) {
      throw new SandboxError('명령이 비어 있습니다.');
    }
  }
}
