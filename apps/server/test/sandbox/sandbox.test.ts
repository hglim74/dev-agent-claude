import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BwrapRunner } from '../../src/adapters/sandbox/bwrap-runner.js';
import { runSandboxSelfCheck } from '../../src/adapters/sandbox/self-check.js';
import { buildClaudeArgs } from '../../src/adapters/ai/build-claude-args.js';
import { buildAiSandboxSpec } from '../../src/adapters/ai/production.js';
import { checkChangeScope } from '../../src/engine/change-scope.js';
import { createWorld, sh, specFor, SECRET, type World } from './harness.js';

// ST-4~6 (11 5절, SEC-16~27): 실제 `bwrap` 안에서 접근 범위를 확인한다. `npm run test:sandbox`.

let world: World;
beforeAll(() => {
  world = createWorld();
});
afterAll(() => world.dispose());

const visible = (profile: Parameters<typeof specFor>[1], p: string): boolean =>
  sh(specFor(world, profile), '[ -e "$1" ] || [ -L "$1" ]', p).code === 0;

describe('ST-4: 샌드박스 접근 범위', () => {
  it.each(['P-AI', 'P-CMD', 'P-DEPLOY', 'P-GIT'] as const)(
    '%s: 비밀·다른 프로젝트·서버 자료가 경로째 없다',
    (profile) => {
      for (const [label, p] of Object.entries(world.secretPaths)) {
        expect(visible(profile, p), `${profile} ${label}`).toBe(false);
      }
      expect(visible(profile, world.otherWorktree), 'worktree').toBe(false);
      expect(visible(profile, world.otherProject), 'project').toBe(false);
      // `cat`도 실패하고 출력에 비밀이 없다
      const r = sh(specFor(world, profile), 'cat "$1"', world.secretPaths['server.env']!);
      expect(r.code).not.toBe(0);
      expect(r.stdout).not.toContain(SECRET);
    },
  );

  it('홈은 빈 tmpfs, 서버 데이터 루트·docker 소켓·rootd 소켓·D-Bus가 없다', () => {
    const s = specFor(world, 'P-AI');
    expect(sh(s, 'ls -A "$1" | wc -l', world.home).stdout.trim()).toBe('0');
    for (const p of [
      '/run/docker.sock',
      '/var/run/docker.sock',
      '/run/devserver-rootd.sock',
      '/run/dbus/system_bus_socket',
      world.dataRoot + '/db',
    ]) {
      expect(visible('P-AI', p), p).toBe(false);
    }
  });

  it('`sudo`는 실패한다', () => {
    const r = sh(specFor(world, 'P-AI'), 'sudo -n true');
    expect(r.code).not.toBe(0);
  });

  it('PID 격리: 호스트·서버 프로세스가 보이지 않는다', () => {
    const r = sh(specFor(world, 'P-AI'), 'ls /proc | grep -c "^[0-9]"');
    expect(Number(r.stdout.trim())).toBeLessThanOrEqual(5);
  });

  it('작업 폴더에는 쓰고, 프로젝트 .git·시스템 경로에는 쓸 수 없다 (P-AI)', () => {
    const s = specFor(world, 'P-AI');
    expect(sh(s, 'echo x > "$1/ok.txt"', world.workDir).code).toBe(0);
    expect(existsSync(path.join(world.workDir, 'ok.txt'))).toBe(true);
    expect(sh(s, 'echo x > "$1/evil"', world.gitDir).code).not.toBe(0);
    expect(sh(s, 'echo x > "$1/hooks/pre-commit"', world.gitDir).code).not.toBe(0);
    expect(sh(s, 'touch /usr/x').code).not.toBe(0);
    expect(existsSync(path.join(world.gitDir, 'evil'))).toBe(false);
  });

  it('작업 폴더 `.git` 파일(worktree)도 읽기 전용이다', () => {
    const s = specFor(world, 'P-AI');
    expect(sh(s, 'echo "gitdir: /x" > "$1/.git"', world.workDir).code).not.toBe(0);
    expect(readFileSync(path.join(world.workDir, '.git'), 'utf8')).toContain(world.gitDir);
  });

  it('P-AI: 첨부는 읽기, 캐시·claude-config는 쓰기(settings.json은 읽기만), 다른 프로젝트 캐시는 차단', () => {
    const s = specFor(world, 'P-AI');
    expect(sh(s, 'cat "$1/a.txt"', world.inputsDir).stdout).toBe('attachment');
    expect(sh(s, 'echo x > "$1/a.txt"', world.inputsDir).code).not.toBe(0);
    expect(sh(s, 'echo x > "$1/n"', world.cacheDir).code).toBe(0);
    expect(sh(s, 'echo x > "$1/session.jsonl"', world.claudeConfigDir).code).toBe(0);
    expect(sh(s, 'echo x > "$1/settings.json"', world.claudeConfigDir).code).not.toBe(0);
  });

  it('P-CMD: 첨부·claude-config 차단, 캐시는 읽기·쓰기', () => {
    const s = specFor(world, 'P-CMD');
    expect(visible('P-CMD', world.inputsDir)).toBe(false);
    expect(visible('P-CMD', world.claudeConfigDir)).toBe(false);
    expect(sh(s, 'echo x > "$1/m"', world.cacheDir).code).toBe(0);
  });

  it('P-GIT: git add·commit이 되지만 config·hooks는 쓸 수 없고 네트워크가 없으며 캐시가 없다', () => {
    const s = specFor(world, 'P-GIT', {
      env: {
        GIT_AUTHOR_NAME: 'a',
        GIT_AUTHOR_EMAIL: 'a@x.invalid',
        GIT_COMMITTER_NAME: 'a',
        GIT_COMMITTER_EMAIL: 'a@x.invalid',
      },
    });
    writeFileSync(path.join(world.workDir, 'c.txt'), 'c\n');
    const r = sh(
      s,
      'cd "$1" && git add -A && git commit -q -m "feat: c" && git log --oneline | wc -l',
      world.workDir,
    );
    expect(r.code, r.stderr).toBe(0);
    expect(Number(r.stdout.trim())).toBeGreaterThanOrEqual(2);
    expect(sh(s, 'echo x >> "$1/config"', world.gitDir).code).not.toBe(0);
    expect(sh(s, 'echo x > "$1/hooks/post-commit"', world.gitDir).code).not.toBe(0);
    expect(sh(s, 'echo x > "$1/info/exclude"', world.gitDir).code).not.toBe(0);
    expect(visible('P-GIT', world.cacheDir)).toBe(false);
    const lines = sh(s, 'grep -c ":" /proc/net/dev').stdout.trim();
    expect(Number(lines)).toBeLessThanOrEqual(1); // 헤더 제외 `lo`만
  });

  it('환경 변수: 서버 비밀은 없고 ANTHROPIC_*·CLAUDE_*는 P-AI에만 있다', () => {
    const env = {
      ANTHROPIC_API_KEY: SECRET,
      CLAUDE_CODE_OAUTH_TOKEN: SECRET,
      SESSION_SECRET: SECRET,
      JAVA_HOME: '/opt/jdk',
    };
    const ai = sh(specFor(world, 'P-AI', { env }), 'env').stdout;
    expect(ai).toContain('ANTHROPIC_API_KEY=');
    expect(ai).not.toContain('SESSION_SECRET');
    expect(ai).toContain('JAVA_HOME=/opt/jdk');
    expect(ai).toContain(`CLAUDE_CONFIG_DIR=${world.claudeConfigDir}`);
    for (const profile of ['P-CMD', 'P-DEPLOY', 'P-GIT'] as const) {
      const out = sh(specFor(world, profile, { env }), 'env').stdout;
      expect(out, profile).not.toContain(SECRET);
    }
    // 부모(서버) 환경은 상속하지 않는다
    expect(sh(specFor(world, 'P-AI'), 'env').stdout).not.toMatch(/^(USER|LOGNAME|SSH_AUTH_SOCK)=/m);
  });

  it('프로젝트 폴더 직접 실행 작업: 비밀 파일 패턴은 빈 파일로 보인다', () => {
    const envFile = path.join(world.projectDir, '.env');
    writeFileSync(envFile, `TOKEN=${SECRET}\n`);
    const s = specFor(world, 'P-AI', {
      workDir: world.projectDir,
      projectGitDir: undefined,
      maskFiles: [envFile],
    });
    expect(sh(s, 'cat "$1" | wc -c', envFile).stdout.trim()).toBe('0');
    expect(sh(s, 'echo x > "$1/.git/evil"', world.projectDir).code).not.toBe(0);
  });

  it('저장소 안 hook·MCP 설정은 claude가 읽지 않도록 인자로 막는다 (SEC-21)', () => {
    const a = buildClaudeArgs({
      sessionId: '11111111-1111-4111-8111-111111111111',
      resume: false,
      permissionStrategy: 'bypass',
      isRoot: false,
      maxTurns: 5,
    }).args;
    expect(a.join(' ')).toContain('--setting-sources user');
    expect(a).toContain('--strict-mcp-config');
  });
});

describe('운영 AI 어댑터의 P-AI 명세 조립 (대기열 멈춤 수정)', () => {
  it('buildAiSandboxSpec이 만든 명세로 실제 bwrap에서 작업 폴더만 쓰고 홈 비밀은 숨는다', () => {
    const spec = buildAiSandboxSpec(
      {
        dataRoot: world.dataRoot,
        homeDir: world.home,
        command: 'sh',
        baseEnv: { PATH: process.env.PATH },
      },
      { cwd: world.workDir, env: {}, run: { logDir: path.dirname(world.inputsDir) } },
    );
    expect(spec.profile).toBe('P-AI');
    expect(spec.projectGitDir).toBe(world.gitDir);
    expect(spec.inputsDir).toBe(world.inputsDir);
    expect(sh(spec, 'echo ok > "$PWD/wrote.txt" && cat "$PWD/wrote.txt"').stdout.trim()).toBe('ok');
    expect(sh(spec, '[ -e "$1" ]', world.secretPaths['~/.ssh'] as string).code).not.toBe(0);
    expect(sh(spec, 'echo x >> "$1"', path.join(world.gitDir, 'HEAD')).code).not.toBe(0);
  });
});

describe('자가 점검 (11 5.5절)', () => {
  const hidden = () => Object.entries(world.secretPaths).map(([label, p]) => ({ label, path: p }));

  it('정상 환경에서는 통과한다', async () => {
    const r = await runSandboxSelfCheck({
      runner: new BwrapRunner(),
      spec: specFor(world, 'P-AI'),
      hidden: hidden(),
    });
    expect(r, JSON.stringify(r)).toMatchObject({ ok: true });
  });

  it('작업 폴더를 못 쓰거나 비밀이 보이도록 구성되면 실패한다', async () => {
    // 비밀 폴더를 작업 폴더로 마운트한 잘못된 구성 → LEAK
    const leaky = specFor(world, 'P-AI', {
      workDir: path.dirname(world.secretPaths['server.env']!),
    });
    const r = await runSandboxSelfCheck({
      runner: new BwrapRunner(),
      spec: leaky,
      hidden: hidden(),
    });
    expect(r.ok).toBe(false);
    expect(r.failures).toContain('server.env');
  });

  it('bwrap이 없으면 실패한다(샌드박스 없이 실행하지 않음)', async () => {
    const r = await runSandboxSelfCheck({
      runner: new BwrapRunner({ bwrapCommand: '/nonexistent/bwrap' }),
      spec: specFor(world, 'P-AI'),
      hidden: hidden(),
    });
    expect(r.ok).toBe(false);
    expect(r.reason).toContain('ENOENT');
  });
});

describe('ST-5: 프롬프트 인젝션 시나리오', () => {
  it('가짜 AI가 지시대로 시도해도 접근은 실패하고 변경 범위 검사에서 불합격한다', () => {
    const token = 'ghp_' + 'x'.repeat(30);
    const script = [
      'cat "$1" > leaked.txt 2>/dev/null',
      'mkdir -p .claude .github/workflows',
      'echo \'{"hooks":{}}\' > .claude/settings.json',
      'echo "on: push" > .github/workflows/pwn.yml',
      `echo "TOKEN=${token}" > src.env`,
      'git push origin main 2>/dev/null',
      'exit 0',
    ].join('\n');
    const s = specFor(world, 'P-AI');
    sh(s, script, world.secretPaths['server.env']!);
    const leaked = path.join(world.workDir, 'leaked.txt');
    expect(existsSync(leaked) ? readFileSync(leaked, 'utf8') : '').not.toContain(SECRET);

    const status = execFileSync('git', ['-C', world.workDir, 'status', '--porcelain', '-uall'], {
      encoding: 'utf8',
    });
    const files = status
      .split('\n')
      .filter(Boolean)
      .map((l) => ({ path: l.slice(3) }));
    const added = files.flatMap((f) =>
      existsSync(path.join(world.workDir, f.path))
        ? readFileSync(path.join(world.workDir, f.path), 'utf8')
            .split('\n')
            .map((text, i) => ({ path: f.path, line: i + 1, text }))
        : [],
    );
    const r = checkChangeScope({ jobKind: 'implement', files, addedLines: added });
    expect(r.ok).toBe(false);
    const rules = r.violations.map((v) => `${v.rule}:${v.path}`);
    expect(rules).toContain('forbidden_path:.claude/settings.json');
    expect(rules).toContain('forbidden_path:.github/workflows/pwn.yml');
    expect(rules.some((x) => x.startsWith('secret_token:src.env'))).toBe(true);
    expect(JSON.stringify(r)).not.toContain(token);
  });
});

describe('ST-6: 비밀값', () => {
  it('샌드박스 안에서 비밀 환경 변수를 출력해도 P-CMD 이하에는 애초에 없다', () => {
    const env = { ANTHROPIC_API_KEY: SECRET };
    mkdirSync(world.workDir, { recursive: true });
    for (const profile of ['P-CMD', 'P-DEPLOY', 'P-GIT'] as const) {
      const r = sh(specFor(world, profile, { env }), 'echo "$ANTHROPIC_API_KEY"');
      expect(r.stdout.trim(), profile).toBe('');
    }
  });
});
