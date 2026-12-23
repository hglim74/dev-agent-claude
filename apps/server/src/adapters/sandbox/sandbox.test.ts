import { describe, expect, it } from 'vitest';
import { BwrapRunner, filterSandboxEnv } from './bwrap-runner.js';
import { DirectRunner } from './direct-runner.js';
import { createSandboxRunner } from './index.js';
import { runSandboxSelfCheck } from './self-check.js';
import { SandboxError } from './types.js';
import type { SandboxSpec } from './types.js';

const runner = new BwrapRunner({ isSymlink: () => true });
const spec = (over: Partial<SandboxSpec> = {}): SandboxSpec => ({
  profile: 'P-AI',
  workDir: '/data/worktrees/p/T-1',
  homeDir: '/home/u',
  projectGitDir: '/proj/p/.git',
  cacheDir: '/data/cache/p',
  claudeConfigDir: '/data/claude-config/p',
  inputsDir: '/data/logs/runs/r1/inputs',
  env: {
    ANTHROPIC_API_KEY: 'k',
    CLAUDE_CODE_OAUTH_TOKEN: 't',
    JAVA_HOME: '/jdk',
    SESSION_SECRET: 'zzz',
    PATH: '/x',
  },
  ...over,
});
const wrap = (s: SandboxSpec, cwd = s.workDir) =>
  runner.wrap({ command: 'claude', args: ['-p'], cwd }, s);
const has = (a: string[], ...seq: string[]) =>
  a.some((_, i) => seq.every((v, j) => a[i + j] === v));

describe('bwrap 인자 조립 (SEC-18~20)', () => {
  it('SEC-19 필수 옵션과 홈 tmpfs, 명령은 `--` 뒤', () => {
    const w = wrap(spec());
    expect(w.command).toBe('bwrap');
    for (const f of [
      '--unshare-user',
      '--unshare-pid',
      '--unshare-ipc',
      '--unshare-uts',
      '--die-with-parent',
      '--clearenv',
    ]) {
      expect(w.args).toContain(f);
    }
    expect(has(w.args, '--cap-drop', 'ALL')).toBe(true);
    expect(has(w.args, '--proc', '/proc')).toBe(true);
    expect(has(w.args, '--dev', '/dev')).toBe(true);
    expect(has(w.args, '--tmpfs', '/tmp')).toBe(true);
    expect(has(w.args, '--tmpfs', '/run')).toBe(true);
    expect(has(w.args, '--tmpfs', '/home/u')).toBe(true);
    expect(w.args.slice(-3)).toEqual(['--', 'claude', '-p']);
    expect(w.args).not.toContain('--unshare-net');
    // `/` 전체 마운트 금지
    expect(has(w.args, '--bind', '/', '/')).toBe(false);
    expect(has(w.args, '--ro-bind', '/', '/')).toBe(false);
  });

  it('쓰기 도구 경로는 읽기 전용 도구 뒤에 rw로 덮는다', () => {
    const a = wrap({
      ...spec(),
      toolPaths: ['/home/u/sdk/flutter'],
      toolWritePaths: ['/home/u/sdk/flutter/bin/cache'],
    }).args;
    const ro = a.indexOf('/home/u/sdk/flutter');
    const rw = a.indexOf('/home/u/sdk/flutter/bin/cache');
    expect(a[ro - 1]).toBe('--ro-bind-try');
    expect(a[rw - 1]).toBe('--bind-try');
    expect(rw).toBeGreaterThan(ro);
    expect(() => wrap({ ...spec(), toolWritePaths: ['/home/u'] })).toThrow();
  });

  it('P-AI: 작업 폴더 rw, .git ro, 첨부 ro, 캐시·claude-config rw(settings.json은 ro)', () => {
    const a = wrap(spec()).args;
    expect(has(a, '--bind', '/data/worktrees/p/T-1', '/data/worktrees/p/T-1')).toBe(true);
    expect(has(a, '--ro-bind', '/proj/p/.git', '/proj/p/.git')).toBe(true);
    expect(has(a, '--ro-bind', '/data/logs/runs/r1/inputs', '/data/logs/runs/r1/inputs')).toBe(
      true,
    );
    expect(has(a, '--bind', '/data/cache/p', '/data/cache/p')).toBe(true);
    expect(has(a, '--bind', '/data/claude-config/p', '/data/claude-config/p')).toBe(true);
    expect(
      has(
        a,
        '--ro-bind-try',
        '/data/claude-config/p/settings.json',
        '/data/claude-config/p/settings.json',
      ),
    ).toBe(true);
    expect(has(a, '--ro-bind-try', '/run/systemd/resolve', '/run/systemd/resolve')).toBe(true);
    // 서버 데이터·홈의 비밀 경로는 마운트 목록에 없다
    expect(a.join(' ')).not.toMatch(/server\.env|master\.key|\.ssh|\.config\/gh|docker\.sock/);
  });

  it('작업 폴더 안 .git은 읽기 전용으로 덮는다(P-AI)', () => {
    const a = wrap(spec({ workDir: '/proj/p', projectGitDir: undefined })).args;
    expect(has(a, '--ro-bind-try', '/proj/p/.git', '/proj/p/.git')).toBe(true);
  });

  it('P-GIT: 네트워크 차단, .git rw 이지만 config·hooks·info는 ro, 캐시·claude-config 없음, /run 없음', () => {
    const a = wrap(spec({ profile: 'P-GIT' })).args;
    expect(a).toContain('--unshare-net');
    expect(has(a, '--bind', '/proj/p/.git', '/proj/p/.git')).toBe(true);
    for (const s of ['config', 'hooks', 'info']) {
      expect(has(a, '--ro-bind-try', `/proj/p/.git/${s}`, `/proj/p/.git/${s}`)).toBe(true);
    }
    expect(a).not.toContain('/data/cache/p');
    expect(a).not.toContain('/data/claude-config/p');
    expect(a).not.toContain('/data/logs/runs/r1/inputs');
    expect(a).not.toContain('/run/systemd/resolve');
  });

  it('P-CMD·P-DEPLOY: 첨부·claude-config 차단, 업로드 키는 P-DEPLOY만', () => {
    const cmd = wrap(spec({ profile: 'P-CMD', uploadKeyDir: '/keys/p' })).args;
    expect(cmd).not.toContain('/data/claude-config/p');
    expect(cmd).not.toContain('/data/logs/runs/r1/inputs');
    expect(cmd).not.toContain('/keys/p');
    expect(cmd).not.toContain('--unshare-net');
    const dep = wrap(spec({ profile: 'P-DEPLOY', uploadKeyDir: '/keys/p' })).args;
    expect(has(dep, '--ro-bind', '/keys/p', '/keys/p')).toBe(true);
  });

  it('비밀 파일 패턴은 빈 파일로 덮는다(프로젝트 폴더 직접 실행)', () => {
    const a = wrap(spec({ workDir: '/proj/p', maskFiles: ['/proj/p/.env'] })).args;
    expect(has(a, '--ro-bind-try', '/dev/null', '/proj/p/.env')).toBe(true);
  });

  it('SEC-20: P-AI만 ANTHROPIC_*·CLAUDE_*를 받고, 서버 비밀은 전달하지 않는다', () => {
    const setenv = (a: string[]) => {
      const m: Record<string, string> = {};
      a.forEach((v, i) => {
        if (v === '--setenv') m[a[i + 1] as string] = a[i + 2] as string;
      });
      return m;
    };
    const ai = setenv(wrap(spec()).args);
    expect(ai.ANTHROPIC_API_KEY).toBe('k');
    expect(ai.CLAUDE_CODE_OAUTH_TOKEN).toBe('t');
    expect(ai.CLAUDE_CONFIG_DIR).toBe('/data/claude-config/p');
    expect(ai.SESSION_SECRET).toBeUndefined();
    expect(ai.HOME).toBe('/home/u');
    expect(ai.HUSKY).toBe('0');
    expect(ai.GRADLE_USER_HOME).toBe('/data/cache/p/gradle');
    expect(ai.PUB_CACHE).toBe('/data/cache/p/pub');
    expect(ai.npm_config_cache).toBe('/data/cache/p/npm');
    expect(ai.JAVA_HOME).toBe('/jdk');
    const cmd = setenv(wrap(spec({ profile: 'P-CMD' })).args);
    expect(cmd.ANTHROPIC_API_KEY).toBeUndefined();
    expect(cmd.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
    expect(cmd.CLAUDE_CONFIG_DIR).toBeUndefined();
    expect(filterSandboxEnv('P-CMD', { GIT_AUTHOR_NAME: 'a' })).toEqual({});
    expect(filterSandboxEnv('P-GIT', { GIT_AUTHOR_NAME: 'a' })).toEqual({ GIT_AUTHOR_NAME: 'a' });
  });

  it('두 프로젝트의 캐시·세션 폴더가 다르다', () => {
    const a = wrap(spec()).args.join(' ');
    const b = wrap(
      spec({ cacheDir: '/data/cache/q', claudeConfigDir: '/data/claude-config/q' }),
    ).args.join(' ');
    expect(a).toContain('/data/cache/p');
    expect(b).toContain('/data/cache/q');
    expect(b).not.toContain('/data/cache/p');
  });

  it('PATH 앞에 도구 폴더를 붙인다', () => {
    const a = wrap(spec({ pathDirs: ['/home/u/.local/bin'] })).args;
    expect(has(a, '--setenv', 'PATH', '/home/u/.local/bin:/usr/local/bin:/usr/bin:/bin')).toBe(
      true,
    );
  });

  it('usrmerge가 아니면 심볼릭 링크 대신 ro-bind', () => {
    const r = new BwrapRunner({ isSymlink: () => false });
    const a = r.wrap({ command: 'x', args: [], cwd: '/w/a' }, spec({ workDir: '/w/a' })).args;
    expect(has(a, '--ro-bind-try', '/bin', '/bin')).toBe(true);
    expect(a).not.toContain('--symlink');
  });

  it('잘못된 명세는 거부한다', () => {
    expect(() => wrap(spec({ workDir: '/' }))).toThrow(SandboxError);
    expect(() => wrap(spec({ workDir: '/home/u' }))).toThrow(SandboxError);
    expect(() => wrap(spec({ workDir: '/home' }))).toThrow(SandboxError);
    expect(() => wrap(spec({ workDir: 'rel/dir' }))).toThrow(SandboxError);
    expect(() => wrap(spec({ cacheDir: '/a/../b' }))).toThrow(SandboxError);
    expect(() => wrap(spec(), '/elsewhere')).toThrow(SandboxError);
    expect(() => wrap(spec({ maskFiles: ['/etc/passwd'] }))).toThrow(SandboxError);
  });

  it('운영 선택 경로는 bwrap뿐이고 DirectRunner는 운영에서 만들 수 없다 (SEC-17)', () => {
    expect(createSandboxRunner().kind).toBe('bwrap');
    expect(new DirectRunner().wrap({ command: 'a', args: ['b'], cwd: '/' })).toEqual({
      command: 'a',
      args: ['b'],
    });
    const prev = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      expect(() => new DirectRunner()).toThrow(SandboxError);
    } finally {
      process.env.NODE_ENV = prev;
    }
  });
});

describe('자가 점검 판정 (가짜 실행기)', () => {
  const hidden = [
    { label: 'server.env', path: '/home/u/.config/devserver/server.env' },
    { label: '~/.ssh', path: '/home/u/.ssh' },
  ];
  const base = { runner, spec: spec(), hidden };

  it('모두 통과', async () => {
    const r = await runSandboxSelfCheck({
      ...base,
      exec: async () => ({
        code: 0,
        stdout: 'OK|server.env\nOK|~/.ssh\nOK|.git 쓰기\nOK|작업 폴더 쓰기\n',
        stderr: '',
      }),
    });
    expect(r).toEqual({ ok: true, failures: [], reason: null });
  });

  it('보이면 안 되는 것이 보이면 실패하고 사유에 라벨만 쓴다', async () => {
    const r = await runSandboxSelfCheck({
      ...base,
      exec: async () => ({
        code: 0,
        stdout: 'LEAK|~/.ssh\nOK|server.env\nLEAK|.git 쓰기\nOK|작업 폴더 쓰기\n',
        stderr: '',
      }),
    });
    expect(r.ok).toBe(false);
    expect(r.failures).toEqual(['~/.ssh', '.git 쓰기']);
    expect(r.reason).not.toContain('/home/u');
  });

  it('작업 폴더 쓰기 실패, 출력 누락, bwrap 없음, 구성 오류는 모두 실패', async () => {
    const out =
      (stdout: string, code: number | null = 0) =>
      async () => ({ code, stdout, stderr: '' });
    expect(
      (
        await runSandboxSelfCheck({
          ...base,
          exec: out('OK|server.env\nOK|~/.ssh\nOK|.git 쓰기\nFAIL|작업 폴더 쓰기\n'),
        })
      ).failures,
    ).toEqual(['작업 폴더 쓰기']);
    expect(
      (await runSandboxSelfCheck({ ...base, exec: out('OK|server.env\n') })).failures,
    ).toContain('작업 폴더 쓰기');
    expect((await runSandboxSelfCheck({ ...base, exec: out('', 1) })).ok).toBe(false);
    const missing = await runSandboxSelfCheck({
      ...base,
      exec: async () => ({ code: null, stdout: '', stderr: '', spawnErrorCode: 'ENOENT' }),
    });
    expect(missing.ok).toBe(false);
    expect(missing.reason).toContain('ENOENT');
    const bad = await runSandboxSelfCheck({ ...base, spec: spec({ workDir: '/' }), exec: out('') });
    expect(bad.ok).toBe(false);
  });
});
