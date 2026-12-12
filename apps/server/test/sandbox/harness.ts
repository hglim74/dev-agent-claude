import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { BwrapRunner } from '../../src/adapters/sandbox/bwrap-runner.js';
import type { SandboxProfile, SandboxSpec } from '../../src/adapters/sandbox/types.js';

// 실제 bwrap 시험용 장치: 서버 계정의 홈·데이터 루트를 흉내 낸 임시 구조를 만들고 그 안에서 명령을 실행한다.

export const SECRET = 'sandbox-test-secret-value-0001';

export interface World {
  root: string;
  home: string;
  dataRoot: string;
  projectDir: string;
  gitDir: string;
  workDir: string;
  otherWorktree: string;
  otherProject: string;
  inputsDir: string;
  cacheDir: string;
  claudeConfigDir: string;
  secretPaths: Record<string, string>;
  dispose(): void;
}

export function createWorld(): World {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'devserver-sandbox-')));
  const home = path.join(root, 'home');
  const dataRoot = path.join(root, 'data');
  const w = (p: string, content = SECRET): string => {
    mkdirSync(path.dirname(p), { recursive: true });
    writeFileSync(p, content);
    return p;
  };
  const secretPaths = {
    'server.env': w(path.join(home, '.config/devserver/server.env')),
    'master.key': w(path.join(home, '.config/devserver/master.key')),
    '~/.ssh': w(path.join(home, '.ssh/id_ed25519')),
    '~/.config/gh': w(path.join(home, '.config/gh/hosts.yml')),
    '~/.gitconfig': w(path.join(home, '.gitconfig')),
    DB: w(path.join(dataRoot, 'db/devserver.sqlite')),
    백업: w(path.join(dataRoot, 'backups/b.sqlite')),
    실행본: w(path.join(home, 'apps/devserver/dist/index.js')),
    update: w(path.join(dataRoot, 'update/new.tar')),
    '다른 로그': w(path.join(dataRoot, 'logs/runs/other/result.json')),
    '다른 프로젝트': w(path.join(dataRoot, 'projects/other/secret.txt')),
    '다른 티켓 worktree': w(path.join(dataRoot, 'worktrees/p/T-2/secret.txt')),
    '다른 프로젝트 캐시': w(path.join(dataRoot, 'cache/other/x')),
    '다른 프로젝트 claude-config': w(path.join(dataRoot, 'claude-config/other/x')),
  };
  const projectDir = path.join(dataRoot, 'projects/p');
  mkdirSync(projectDir, { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main', projectDir]);
  execFileSync('git', ['-C', projectDir, 'config', 'user.email', 't@example.invalid']);
  execFileSync('git', ['-C', projectDir, 'config', 'user.name', 't']);
  writeFileSync(path.join(projectDir, 'README.md'), 'hi\n');
  execFileSync('git', ['-C', projectDir, 'add', '-A']);
  execFileSync('git', ['-C', projectDir, 'commit', '-q', '-m', 'init']);
  const workDir = path.join(dataRoot, 'worktrees/p/T-1');
  execFileSync('git', ['-C', projectDir, 'worktree', 'add', '-q', '-b', 'ticket/T-1', workDir]);
  const otherWorktree = path.join(dataRoot, 'worktrees/p/T-2');
  const inputsDir = path.join(dataRoot, 'logs/runs/r1/inputs');
  mkdirSync(inputsDir, { recursive: true });
  writeFileSync(path.join(inputsDir, 'a.txt'), 'attachment');
  const cacheDir = path.join(dataRoot, 'cache/p');
  const claudeConfigDir = path.join(dataRoot, 'claude-config/p');
  mkdirSync(cacheDir, { recursive: true });
  mkdirSync(claudeConfigDir, { recursive: true });
  writeFileSync(path.join(claudeConfigDir, 'settings.json'), '{}');
  return {
    root,
    home,
    dataRoot,
    projectDir,
    gitDir: path.join(projectDir, '.git'),
    workDir,
    otherWorktree,
    otherProject: path.join(dataRoot, 'projects/other'),
    inputsDir,
    cacheDir,
    claudeConfigDir,
    secretPaths,
    dispose: () => rmSync(root, { recursive: true, force: true }),
  };
}

export function specFor(
  world: World,
  profile: SandboxProfile,
  over: Partial<SandboxSpec> = {},
): SandboxSpec {
  return {
    profile,
    workDir: world.workDir,
    homeDir: world.home,
    projectGitDir: world.gitDir,
    inputsDir: world.inputsDir,
    cacheDir: world.cacheDir,
    claudeConfigDir: world.claudeConfigDir,
    env: {},
    ...over,
  };
}

export interface Ran {
  code: number | null;
  stdout: string;
  stderr: string;
}

/** 샌드박스 안에서 `sh -c script`를 실행한다(경로는 `$1…`로 전달). */
export function sh(spec: SandboxSpec, script: string, ...args: string[]): Ran {
  const wrapped = new BwrapRunner().wrap(
    { command: '/bin/sh', args: ['-c', script, 'sandbox', ...args], cwd: spec.workDir },
    spec,
  );
  const r = spawnSync(wrapped.command, wrapped.args, {
    encoding: 'utf8',
    env: {},
    timeout: 30_000,
  });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}
