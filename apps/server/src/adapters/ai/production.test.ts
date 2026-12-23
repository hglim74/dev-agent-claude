import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { getTestRoot } from '../../../test/harness/test-root.js';
import { FakeClock } from '../host/clock.js';
import { FakeSpawner } from '../process/spawn.js';
import type { SandboxRunner, SandboxSpec, WrapInput } from '../sandbox/types.js';
import type { AiRunRequest } from './claude-adapter.js';
import { createProductionAiAdapter, resolveProjectGitDir, toolchainMounts } from './production.js';

const SID = '11111111-2222-4333-8444-555555555555';
const OK = '{"type":"result","is_error":false,"result":"ok","num_turns":1}\n';

let seq = 0;
function dir(): string {
  const d = path.join(getTestRoot().root, `prod-ai-${++seq}`);
  mkdirSync(d, { recursive: true });
  return d;
}

class FakeSandbox implements SandboxRunner {
  readonly kind = 'direct' as const;
  calls: { input: WrapInput; spec: SandboxSpec }[] = [];
  wrap(input: WrapInput, spec: SandboxSpec) {
    this.calls.push({ input, spec });
    return { command: 'fake-bwrap', args: ['--', input.command, ...input.args] };
  }
}

function setup(
  cwdSetup: (cwd: string, root: string) => void,
  req: Partial<AiRunRequest> = {},
  slug: string | null = 'proj',
) {
  const root = dir();
  const cwd = path.join(root, 'work');
  mkdirSync(cwd, { recursive: true });
  cwdSetup(cwd, root);
  const sandbox = new FakeSandbox();
  const spawner = new FakeSpawner([{ stdout: [OK] }]);
  const adapter = createProductionAiAdapter({
    spawner,
    clock: new FakeClock(),
    dataRoot: path.join(root, 'data'),
    homeDir: path.join(root, 'home'),
    sandbox,
    claudeEnv: { CLAUDE_CODE_OAUTH_TOKEN: 'default-token' },
    resolveSlug: (c) => (c === cwd ? (slug ?? undefined) : undefined),
    baseEnv: { PATH: '/usr/bin' },
    isRoot: false,
  });
  const run = (over: Partial<AiRunRequest> = {}) =>
    adapter.run({
      runId: 'r1',
      logDir: path.join(root, 'logs', 'runs', 'r1'),
      cwd,
      prompt: 'p',
      sessionId: SID,
      resume: false,
      permissionStrategy: 'bypass',
      ...req,
      ...over,
    });
  return { root, cwd, sandbox, spawner, run };
}

describe('resolveProjectGitDir', () => {
  it('폴더 .git은 그대로, worktree .git 파일은 commondir까지 따라간다', () => {
    const root = dir();
    const proj = path.join(root, 'proj');
    mkdirSync(path.join(proj, '.git', 'worktrees', 'w1'), { recursive: true });
    expect(resolveProjectGitDir(proj)).toBe(path.join(proj, '.git'));

    const wt = path.join(root, 'wt');
    mkdirSync(wt);
    const wtGit = path.join(proj, '.git', 'worktrees', 'w1');
    writeFileSync(path.join(wt, '.git'), `gitdir: ${wtGit}\n`);
    writeFileSync(path.join(wtGit, 'commondir'), '../..\n');
    expect(resolveProjectGitDir(wt)).toBe(path.join(proj, '.git'));

    expect(resolveProjectGitDir(path.join(root, 'none'))).toBeUndefined();
  });
});

describe('createProductionAiAdapter', () => {
  it('프로젝트 폴더(.git 폴더)와 inputs·claudeConfigDir를 P-AI 명세로 넘긴다', async () => {
    const t = setup((cwd, root) => {
      mkdirSync(path.join(cwd, '.git'));
      mkdirSync(path.join(root, 'logs', 'runs', 'r1', 'inputs'), { recursive: true });
    });
    const r = await t.run();
    expect(r.outcome).toBe('exited');
    const { input, spec } = t.sandbox.calls[0]!;
    expect(spec.profile).toBe('P-AI');
    expect(spec.workDir).toBe(t.cwd);
    expect(input.cwd).toBe(t.cwd);
    expect(spec.projectGitDir).toBe(path.join(t.cwd, '.git'));
    expect(spec.inputsDir).toBe(path.join(t.root, 'logs', 'runs', 'r1', 'inputs'));
    expect(spec.claudeConfigDir).toBe(path.join(t.root, 'data', 'claude-config', 'proj'));
    const home = path.join(t.root, 'home');
    expect(spec.homeDir).toBe(home);
    expect(spec.pathDirs).toEqual([path.join(home, '.local', 'bin')]);
    expect(spec.toolPaths).toContain(path.join(home, '.local', 'bin'));
    expect(spec.toolPaths).toContain(path.dirname(process.execPath));
    // 기본 인증 환경이 서버 env에 실리고, 감싼 명령이 실제 spawn 된다
    expect(spec.env.CLAUDE_CODE_OAUTH_TOKEN).toBe('default-token');
    expect(t.spawner.requests[0]!.command).toBe('fake-bwrap');
  });

  it('slug를 못 찾아도 영속 claudeConfigDir(_default)를 만들어 넘긴다(세션 --resume 유지)', async () => {
    const t = setup(() => {}, {}, null);
    await t.run();
    const { spec } = t.sandbox.calls[0]!;
    expect(spec.claudeConfigDir).toBe(path.join(t.root, 'data', 'claude-config', '_default'));
    expect(existsSync(spec.claudeConfigDir!)).toBe(true);
  });

  it('worktree(.git 파일)면 공통 git dir을, inputs가 없으면 inputsDir 없이 넘긴다', async () => {
    let common = '';
    const t = setup((cwd, root) => {
      common = path.join(root, 'proj', '.git');
      const wtGit = path.join(common, 'worktrees', 'w1');
      mkdirSync(wtGit, { recursive: true });
      writeFileSync(path.join(wtGit, 'commondir'), '../..\n');
      writeFileSync(path.join(cwd, '.git'), `gitdir: ${wtGit}\n`);
    });
    await t.run();
    const { spec } = t.sandbox.calls[0]!;
    expect(spec.projectGitDir).toBe(common);
    expect(spec.inputsDir).toBeUndefined();
  });

  it('요청 claudeEnv가 기본값보다 우선, addDirs는 읽기 경로에 추가', async () => {
    const t = setup(() => {});
    const other = path.join(t.root, 'other');
    mkdirSync(other);
    await t.run({
      claudeEnv: { CLAUDE_CODE_OAUTH_TOKEN: 'req-token' },
      readOnly: true,
      addDirs: [other],
    });
    const { spec } = t.sandbox.calls[0]!;
    expect(spec.env.CLAUDE_CODE_OAUTH_TOKEN).toBe('req-token');
    expect(spec.toolPaths).toContain(other);
    expect(spec.projectGitDir).toBeUndefined();
  });

  it('wrapCommand에 run 요청 정보(readOnly·addDirs·logDir)가 전달된다', async () => {
    const root = dir();
    let seen: unknown;
    const { ClaudeCliAdapter } = await import('./claude-adapter.js');
    const a = new ClaudeCliAdapter({
      spawner: new FakeSpawner([{ stdout: [OK] }]),
      clock: new FakeClock(),
      baseEnv: {},
      isRoot: false,
      wrapCommand: (c) => {
        seen = c.run;
        return { command: c.command, args: c.args };
      },
    });
    await a.run({
      runId: 'r',
      logDir: path.join(root, 'l'),
      cwd: root,
      prompt: 'p',
      sessionId: SID,
      resume: false,
      permissionStrategy: 'bypass',
      readOnly: true,
      addDirs: ['/x'],
    });
    expect(seen).toEqual({ logDir: path.join(root, 'l'), readOnly: true, addDirs: ['/x'] });
  });
});

describe('toolchainMounts', () => {
  it('Flutter SDK는 루트 ro·bin/cache와 pub 캐시 rw, 다른 PATH 폴더는 그 폴더만, 데이터 폴더는 가린다', () => {
    const home = dir();
    const flutterBin = path.join(home, 'sdk', 'flutter', 'bin');
    mkdirSync(path.join(flutterBin, 'internal'), { recursive: true });
    mkdirSync(path.join(flutterBin, 'cache'));
    writeFileSync(path.join(flutterBin, 'flutter'), '');
    writeFileSync(path.join(flutterBin, 'internal', 'shared.sh'), '');
    const localBin = path.join(home, '.local', 'bin');
    const dataRoot = path.join(home, '.local', 'share', 'devserver');
    const platformTools = path.join(home, 'android-sdk', 'platform-tools');
    for (const d of [localBin, dataRoot, platformTools]) mkdirSync(d, { recursive: true });

    const m = toolchainMounts(
      home,
      {
        PATH: [localBin, flutterBin, platformTools, dataRoot, home, '/usr/bin'].join(':'),
        ANDROID_HOME: path.join(home, 'android-sdk'),
        JAVA_HOME: path.join(home, 'nojdk'),
      },
      [dataRoot],
    );
    expect(m.pathDirs).toEqual([localBin, flutterBin, platformTools]);
    expect(m.ro).toEqual([
      localBin,
      path.join(home, 'sdk', 'flutter'),
      platformTools,
      path.join(home, 'android-sdk'),
    ]);
    expect(m.rw).toEqual([path.join(flutterBin, 'cache'), path.join(home, '.pub-cache')]);
    expect(existsSync(path.join(home, '.pub-cache'))).toBe(true);
    // 데이터 폴더를 포함하는 상위(`~/.local`)는 어떤 경로로도 보이지 않는다
    expect(toolchainMounts(home, { PATH: path.join(home, '.local') }, [dataRoot]).ro).toEqual([]);
  });
});
