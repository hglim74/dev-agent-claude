import { existsSync, mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import type { Masker } from '../../config/secrets/mask.js';
import type { Clock } from '../host/clock.js';
import type { Spawner } from '../process/spawn.js';
import { createSandboxRunner, type SandboxRunner, type SandboxSpec } from '../sandbox/index.js';
import { ClaudeCliAdapter, type ClaudeAdapterOptions } from './claude-adapter.js';

// 11 5.2절·SEC-17: 운영의 `claude`는 항상 P-AI 샌드박스(bwrap) 안에서 실행한다.
// 이 모듈은 `ClaudeCliAdapter`와 샌드박스 러너를 잇고, run마다 P-AI `SandboxSpec`을 조립한다.

/** 프로젝트 slug를 모를 때 쓰는 공용 claude 설정 폴더 이름 */
export const DEFAULT_CONFIG_SLUG = '_default';

export interface ProductionAiAdapterOptions {
  spawner: Spawner;
  clock: Clock;
  /** 서버 데이터 루트(`DATA_ROOT`) */
  dataRoot: string;
  /** 서버 계정의 실제 홈(샌드박스 안에서는 빈 tmpfs가 된다) */
  homeDir: string;
  masker?: Masker;
  /** 기본 `createSandboxRunner()`(bwrap). 시험에서만 바꾼다 */
  sandbox?: SandboxRunner;
  /** `claude.env`에서 읽은 기본 인증 환경(요청의 `claudeEnv`가 우선) */
  claudeEnv?: Record<string, string>;
  /** 작업 폴더(cwd)로 프로젝트 slug를 찾는다. 못 찾으면 undefined */
  resolveSlug?(cwd: string): string | undefined;
  command?: string;
  baseEnv?: Record<string, string | undefined>;
  isRoot?: boolean;
}

/** `cwd/.git`이 폴더면 그 경로, worktree의 `gitdir:` 파일이면 `commondir`까지 따라간 공통 git dir. 없으면 undefined */
export function resolveProjectGitDir(cwd: string): string | undefined {
  const dotGit = path.join(cwd, '.git');
  let st;
  try {
    st = statSync(dotGit);
  } catch {
    return undefined;
  }
  if (st.isDirectory()) return dotGit;
  let text: string;
  try {
    text = readFileSync(dotGit, 'utf8');
  } catch {
    return undefined;
  }
  const m = /^gitdir:\s*(.+?)\s*$/m.exec(text);
  if (!m) return undefined;
  let gitdir = path.resolve(cwd, m[1] as string);
  try {
    const common = readFileSync(path.join(gitdir, 'commondir'), 'utf8').trim();
    if (common) gitdir = path.resolve(gitdir, common);
  } catch {
    // commondir가 없으면 gitdir 자체가 공통 git dir이다
  }
  return path.normalize(gitdir);
}

function safeRealDir(p: string): string | undefined {
  try {
    return path.dirname(realpathSync(p));
  } catch {
    return undefined;
  }
}

/** PATH에서 `command`의 실제 파일을 찾아 그 폴더를 돌려준다 */
function commandDir(command: string, pathEnv: string | undefined): string | undefined {
  if (path.isAbsolute(command)) return safeRealDir(command);
  for (const d of (pathEnv ?? '').split(':')) {
    if (!d) continue;
    const f = path.join(d, command);
    if (existsSync(f)) return safeRealDir(f);
  }
  return undefined;
}

/**
 * 서버 PATH·환경 변수에 있는 홈 아래 개발 도구(Flutter·Android SDK·JDK 등)를 샌드박스에서도 보이게 한다.
 * 샌드박스 홈은 빈 tmpfs라 그대로 두면 `verifyCommand`의 도구를 AI가 실행하지 못한다(2026-12-23 운영 NADUFIT).
 * - PATH의 홈 아래 폴더: 그 폴더만 읽기 전용으로 보이고 PATH에 넣는다(상위를 열면 `~/.local`처럼 데이터가 보인다).
 * - Flutter SDK(`bin/flutter`·`bin/internal/shared.sh`): SDK 루트 전체가 필요하고 실행마다 `bin/cache`에 쓰므로,
 *   루트는 읽기 전용, `bin/cache`와 호스트와 같은 경로의 pub 캐시(`~/.pub-cache`)는 읽기·쓰기로 둔다.
 * - `JAVA_HOME`·`ANDROID_HOME`·`ANDROID_SDK_ROOT`: 읽기 전용.
 * 홈 자체나 `protect`(서버 데이터·설정 폴더)를 포함하는 경로는 어느 경우에도 보이지 않는다.
 */
export function toolchainMounts(
  homeDir: string,
  baseEnv: Record<string, string | undefined>,
  protect: readonly string[],
  exists: (p: string) => boolean = existsSync,
): { ro: string[]; rw: string[]; pathDirs: string[] } {
  const ro = new Set<string>();
  const rw = new Set<string>();
  const pathDirs: string[] = [];
  const contains = (parent: string, child: string): boolean => {
    const rel = path.relative(parent, child);
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
  };
  const safe = (p: string): boolean =>
    path.isAbsolute(p) &&
    p !== '/' &&
    !contains(p, homeDir) &&
    !protect.some((x) => contains(p, x)) &&
    exists(p);
  for (const raw of (baseEnv.PATH ?? '').split(':')) {
    if (!raw) continue;
    const d = path.normalize(raw);
    if (!contains(homeDir, d) || !safe(d) || pathDirs.includes(d)) continue;
    pathDirs.push(d);
    const flutterRoot = path.dirname(d);
    if (
      path.basename(d) === 'bin' &&
      exists(path.join(d, 'flutter')) &&
      exists(path.join(d, 'internal', 'shared.sh')) &&
      safe(flutterRoot)
    ) {
      ro.add(flutterRoot);
      rw.add(path.join(d, 'cache'));
      const pubCache = path.join(homeDir, '.pub-cache');
      try {
        mkdirSync(pubCache, { recursive: true });
        rw.add(pubCache);
      } catch {
        // 만들지 못하면 pub 캐시 없이 실행한다(flutter가 pub get에서 실패를 알린다)
      }
    } else {
      ro.add(d);
    }
  }
  for (const k of ['JAVA_HOME', 'ANDROID_HOME', 'ANDROID_SDK_ROOT']) {
    const v = baseEnv[k];
    if (v && safe(path.normalize(v))) ro.add(path.normalize(v));
  }
  return { ro: [...ro], rw: [...rw], pathDirs };
}

export function buildAiSandboxSpec(
  o: {
    dataRoot: string;
    homeDir: string;
    command: string;
    baseEnv: Record<string, string | undefined>;
    resolveSlug?(cwd: string): string | undefined;
  },
  cmd: {
    cwd: string;
    env: Record<string, string>;
    run?: { logDir: string; readOnly?: boolean; addDirs?: readonly string[] };
  },
): SandboxSpec {
  const localBin = path.join(o.homeDir, '.local', 'bin');
  const tools = new Set<string>();
  const claudeDir = commandDir(o.command, o.baseEnv.PATH);
  if (claudeDir) tools.add(claudeDir);
  const nodeDir = safeRealDir(process.execPath);
  if (nodeDir) tools.add(nodeDir);
  tools.add(localBin);
  // `--add-dir`로 읽을 폴더도 보여야 한다(읽기 전용)
  for (const d of cmd.run?.addDirs ?? []) if (path.isAbsolute(d)) tools.add(path.normalize(d));
  const chain = toolchainMounts(o.homeDir, o.baseEnv, [
    o.dataRoot,
    ...(o.baseEnv.DEVSERVER_CONFIG_DIR ? [o.baseEnv.DEVSERVER_CONFIG_DIR] : []),
  ]);
  for (const t of chain.ro) tools.add(t);

  const spec: SandboxSpec = {
    profile: 'P-AI',
    workDir: cmd.cwd,
    homeDir: o.homeDir,
    toolPaths: [...tools],
    pathDirs: [localBin, ...chain.pathDirs.filter((d) => d !== localBin)],
    env: cmd.env,
  };
  if (chain.rw.length > 0) spec.toolWritePaths = chain.rw;
  const gitDir = resolveProjectGitDir(cmd.cwd);
  if (gitDir !== undefined) spec.projectGitDir = gitDir;
  if (cmd.run?.logDir) {
    const inputs = path.join(cmd.run.logDir, 'inputs');
    if (existsSync(inputs)) spec.inputsDir = inputs;
  }
  // claude 세션(`--resume`)은 설정 폴더에 저장된다. 샌드박스 홈은 run마다 사라지는 tmpfs라서, slug를 못 찾아도
  // 항상 영속 폴더(`claude-config/_default`)를 쓴다(2026-12-17 운영 analyze 보정 재시도의
  // "No conversation found with session ID" 원인). 세션 파일은 cwd 기준으로 구분되어 섞이지 않는다.
  const slug = o.resolveSlug?.(cmd.cwd) || DEFAULT_CONFIG_SLUG;
  const configDir = path.join(o.dataRoot, 'claude-config', slug);
  try {
    mkdirSync(configDir, { recursive: true, mode: 0o700 });
  } catch {
    // 만들지 못하면 bwrap 바인드가 실패하며 그 오류가 run 실패로 드러난다
  }
  spec.claudeConfigDir = configDir;
  return spec;
}

/** 운영용 AI 어댑터: `claude`를 bwrap P-AI 샌드박스로 감싸 실행한다. */
export function createProductionAiAdapter(o: ProductionAiAdapterOptions): ClaudeCliAdapter {
  const runner = o.sandbox ?? createSandboxRunner();
  const command = o.command ?? 'claude';
  const baseEnv = o.baseEnv ?? process.env;
  const opts: ClaudeAdapterOptions = {
    spawner: o.spawner,
    clock: o.clock,
    masker: o.masker,
    command,
    baseEnv,
    isRoot: o.isRoot,
    defaultClaudeEnv: o.claudeEnv,
    wrapCommand: (cmd) =>
      runner.wrap(
        { command: cmd.command, args: cmd.args, cwd: cmd.cwd },
        buildAiSandboxSpec(
          {
            dataRoot: o.dataRoot,
            homeDir: o.homeDir,
            command,
            baseEnv,
            resolveSlug: o.resolveSlug,
          },
          cmd,
        ),
      ),
  };
  return new ClaudeCliAdapter(opts);
}
