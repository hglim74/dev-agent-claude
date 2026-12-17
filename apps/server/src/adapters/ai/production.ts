import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import type { Masker } from '../../config/secrets/mask.js';
import type { Clock } from '../host/clock.js';
import type { Spawner } from '../process/spawn.js';
import { createSandboxRunner, type SandboxRunner, type SandboxSpec } from '../sandbox/index.js';
import { ClaudeCliAdapter, type ClaudeAdapterOptions } from './claude-adapter.js';

// 11 5.2절·SEC-17: 운영의 `claude`는 항상 P-AI 샌드박스(bwrap) 안에서 실행한다.
// 이 모듈은 `ClaudeCliAdapter`와 샌드박스 러너를 잇고, run마다 P-AI `SandboxSpec`을 조립한다.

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

  const spec: SandboxSpec = {
    profile: 'P-AI',
    workDir: cmd.cwd,
    homeDir: o.homeDir,
    toolPaths: [...tools],
    pathDirs: [localBin],
    env: cmd.env,
  };
  const gitDir = resolveProjectGitDir(cmd.cwd);
  if (gitDir !== undefined) spec.projectGitDir = gitDir;
  if (cmd.run?.logDir) {
    const inputs = path.join(cmd.run.logDir, 'inputs');
    if (existsSync(inputs)) spec.inputsDir = inputs;
  }
  const slug = o.resolveSlug?.(cmd.cwd);
  if (slug) spec.claudeConfigDir = path.join(o.dataRoot, 'claude-config', slug);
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
