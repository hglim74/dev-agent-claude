import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { allowPushes, cloneOrigin, createBareOrigin, git, rejectPushes } from './bare-repo.js';
import { assertFakeBinaries, FAKE_BIN_DIR, whichInPath } from './fakes-guard.js';
import { getTestRoot } from './test-root.js';

const fixtures = path.resolve(FAKE_BIN_DIR, '../../fixtures');

function tmp(name: string): string {
  const d = path.join(getTestRoot().root, name);
  fs.mkdirSync(d, { recursive: true });
  return d;
}

function writeScenario(dir: string, scenario: unknown): string {
  const p = path.join(dir, 'scenario.json');
  fs.writeFileSync(p, JSON.stringify(scenario));
  return p;
}

function runClaude(
  args: string[],
  opts: { input?: string; cwd?: string; env?: Record<string, string> } = {},
) {
  return spawnSync('claude', args, {
    input: opts.input ?? '',
    cwd: opts.cwd,
    encoding: 'utf8',
    env: { ...process.env, ...opts.env },
  });
}

describe('NB-3 가짜 실행 파일 강제', () => {
  it('setup 후 PATH의 claude·gh·systemctl은 test/fakes/bin', () => {
    expect(() => assertFakeBinaries(process.env)).not.toThrow();
    expect(whichInPath('claude', process.env.PATH)).toBe(path.join(FAKE_BIN_DIR, 'claude'));
  });

  it('PATH에 가짜가 없으면 중단', () => {
    expect(() => assertFakeBinaries({ PATH: '/usr/bin:/bin' })).toThrow(/NB-3/);
  });
});

describe('가짜 claude', () => {
  it('--version·--help·auth status', () => {
    expect(runClaude(['--version']).stdout).toMatch(/^2\.1\.341/);
    const help = runClaude(['--help']).stdout;
    for (const opt of [
      '--output-format',
      '--json-schema',
      '--session-id',
      '--resume',
      '--max-budget-usd',
      '--permission-prompts',
      '--add-dir',
      '--setting-sources',
      '--strict-mcp-config',
    ]) {
      expect(help).toContain(opt);
    }
    expect(help).not.toContain('--max-turns');
    expect(runClaude(['auth', 'status']).status).toBe(0);
    expect(runClaude(['auth', 'status'], { env: { CLAUDE_FAKE_LOGGED_OUT: '1' } }).status).toBe(1);
  });

  it('알 수 없는 옵션은 오류 종료, --max-turns 거부 모드', () => {
    const r = runClaude(['-p', '--bogus']);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("unknown option '--bogus'");
    const m = runClaude(['-p', '--max-turns', '5'], { env: { CLAUDE_FAKE_REJECT_MAX_TURNS: '1' } });
    expect(m.status).toBe(1);
    expect(m.stderr).toContain('--max-turns');
  });

  it('시나리오 1건 실행: stream.jsonl·writeFiles·호출 기록', () => {
    const dir = tmp('claude-scn');
    const work = tmp('claude-work');
    const scenario = writeScenario(dir, {
      calls: [
        {
          match: { jobKind: 'implement' },
          writeFiles: { 'src/lock.ts': 'export const MAX = 3;\n' },
          result: path.join(fixtures, 'stream.jsonl'),
        },
      ],
    });
    const log = path.join(dir, 'calls.jsonl');
    const r = runClaude(['-p', '--output-format', 'stream-json', '--verbose', '--max-turns', '5'], {
      input: '작업 유형: implement\n본문',
      cwd: work,
      env: { CLAUDE_FAKE_SCENARIO: scenario, CLAUDE_FAKE_LOG: log },
    });
    expect(r.status).toBe(0);
    const streamPath = path.join(dir, 'stream.jsonl');
    fs.writeFileSync(streamPath, r.stdout);
    const events = fs
      .readFileSync(streamPath, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { type: string });
    expect(events.map((e) => e.type)).toEqual(['system', 'assistant', 'result']);
    expect(fs.readFileSync(path.join(work, 'src/lock.ts'), 'utf8')).toBe('export const MAX = 3;\n');
    const rec = JSON.parse(fs.readFileSync(log, 'utf8').trim()) as {
      args: string[];
      stdin: string;
      jobKind: string;
      callIndex: number;
    };
    expect(rec.jobKind).toBe('implement');
    expect(rec.stdin).toContain('본문');
    expect(rec.args).toContain('--max-turns');
    expect(rec.callIndex).toBe(0);
  });

  it('순서대로 소비하고 불일치·소진 시 종료 코드 99, exitCode·stderr·지연 반영', () => {
    const dir = tmp('claude-seq');
    const scenario = writeScenario(dir, {
      calls: [
        {
          match: { jobKind: 'implement' },
          result: path.join(fixtures, 'limit-3pm.jsonl'),
          exitCode: 1,
          stderr: 'boom\n',
          delayMs: 20,
        },
        { match: { jobKind: 'implement' }, result: path.join(fixtures, 'stream.jsonl') },
      ],
    });
    const env = { CLAUDE_FAKE_SCENARIO: scenario, CLAUDE_FAKE_LOG: path.join(dir, 'log.jsonl') };
    const input = '작업 유형: implement\n';
    const a = runClaude(['-p'], { input, env });
    expect(a.status).toBe(1);
    expect(a.stderr).toBe('boom\n');
    expect(a.stdout).toContain('usage limit reached');
    expect(runClaude(['-p'], { input, env }).status).toBe(0);
    expect(runClaude(['-p'], { input, env }).status).toBe(99); // 소진
    expect(runClaude(['-p'], { input: '작업 유형: analyze\n', env }).status).toBe(99); // 불일치
  });

  it('동시에 호출돼도 시나리오 항목을 하나씩 나눠 가진다(병렬 analyze)', async () => {
    const dir = tmp('claude-parallel');
    const n = 8;
    const scenario = writeScenario(dir, {
      calls: Array.from({ length: n }, () => ({
        match: { jobKind: 'analyze' },
        result: path.join(fixtures, 'stream.jsonl'),
      })),
    });
    const log = path.join(dir, 'log.jsonl');
    const env = { ...process.env, CLAUDE_FAKE_SCENARIO: scenario, CLAUDE_FAKE_LOG: log };
    const codes = await Promise.all(
      Array.from(
        { length: n },
        () =>
          new Promise<number | null>((resolve) => {
            const p = spawn('claude', ['-p'], { env, stdio: ['pipe', 'ignore', 'ignore'] });
            p.stdin.end('작업 유형: analyze\n');
            p.on('close', resolve);
          }),
      ),
    );
    expect(codes).toEqual(Array.from({ length: n }, () => 0));
    const picked = fs
      .readFileSync(log, 'utf8')
      .trim()
      .split('\n')
      .map((l) => (JSON.parse(l) as { callIndex: number }).callIndex)
      .sort((a, b) => a - b);
    expect(picked).toEqual(Array.from({ length: n }, (_, i) => i));
    expect(fs.existsSync(`${log}.lock`)).toBe(false);
  });

  it('시나리오 미지정이면 99, 무응답은 시간 초과', () => {
    expect(runClaude(['-p'], { input: 'x' }).status).toBe(99);
    const dir = tmp('claude-hang');
    const scenario = writeScenario(dir, { calls: [{ noResponse: true }] });
    const r = spawnSync('claude', ['-p'], {
      input: 'x',
      encoding: 'utf8',
      timeout: 500,
      env: { ...process.env, CLAUDE_FAKE_SCENARIO: scenario },
    });
    expect(r.stdout).toBe('');
    expect(r.signal).toBe('SIGTERM');
  });
});

describe('가짜 systemctl', () => {
  it('호출만 기록한다', () => {
    const log = path.join(tmp('sysctl'), 'log.jsonl');
    execFileSync('systemctl', ['restart', 'devserver-test-x.service'], {
      env: { ...process.env, SYSTEMCTL_FAKE_LOG: log },
    });
    const rec = JSON.parse(fs.readFileSync(log, 'utf8').trim()) as { args: string[] };
    expect(rec.args).toEqual(['restart', 'devserver-test-x.service']);
  });
});

describe('가짜 gh와 bare 저장소 도우미', () => {
  const ghEnv = (root: string): NodeJS.ProcessEnv => ({ ...process.env, GH_FAKE_ROOT: root });
  const gh = (root: string, cwd: string, ...args: string[]): string =>
    execFileSync('gh', args, { cwd, env: ghEnv(root), encoding: 'utf8' });

  it('auth status', () => {
    expect(execFileSync('gh', ['auth', 'status'], { encoding: 'utf8' })).toContain('Logged in');
    expect(
      spawnSync('gh', ['auth', 'status'], { env: { ...process.env, GH_FAKE_LOGGED_OUT: '1' } })
        .status,
    ).toBe(1);
  });

  it('repo create → bare push → delete', () => {
    const root = tmp('gh-root');
    const work = tmp('gh-work');
    git(work, 'init', '-q', '-b', 'main');
    fs.writeFileSync(path.join(work, 'a.txt'), 'a');
    git(work, 'add', '-A');
    git(work, '-c', 'user.name=t', '-c', 'user.email=t@e.invalid', 'commit', '-q', '-m', 'init');
    const bare = gh(
      root,
      work,
      'repo',
      'create',
      'me/demo',
      '--private',
      '--source=.',
      '--remote=origin',
    ).trim();
    expect(bare).toBe(path.join(root, 'repos', 'demo.git'));
    git(work, 'push', '-q', 'origin', 'main');
    expect(git(bare, 'rev-parse', 'main').trim()).toBe(git(work, 'rev-parse', 'HEAD').trim());
    expect(() => gh(root, work, 'repo', 'create', 'me/demo')).toThrow();
    gh(root, work, 'repo', 'delete', 'me/demo', '--yes');
    expect(fs.existsSync(bare)).toBe(false);
  });

  it('pr create → view → merge', () => {
    const root = tmp('gh-pr-root');
    const bare = createBareOrigin({ name: 'prrepo' });
    const work = cloneOrigin(bare, path.join(tmp('gh-pr-work'), 'w'));
    git(work, 'checkout', '-q', '-b', 'feature');
    fs.writeFileSync(path.join(work, 'f.txt'), 'f');
    git(work, 'add', '-A');
    git(work, '-c', 'user.name=t', '-c', 'user.email=t@e.invalid', 'commit', '-q', '-m', 'feat');
    git(work, 'push', '-q', 'origin', 'feature');
    const url = gh(
      root,
      work,
      'pr',
      'create',
      '--title',
      'T',
      '--body',
      'B',
      '--base',
      'main',
    ).trim();
    expect(url).toMatch(/\/pull\/1$/);
    expect(JSON.parse(gh(root, work, 'pr', 'view', '1', '--json', 'state,title'))).toEqual({
      state: 'OPEN',
      title: 'T',
    });
    gh(root, work, 'pr', 'merge', '1', '--merge', '--delete-branch');
    expect(JSON.parse(gh(root, work, 'pr', 'view', '1', '--json', 'state'))).toEqual({
      state: 'MERGED',
    });
    expect(git(bare, 'log', '--format=%s', '-1', 'main')).toContain('Merge pull request #1');
    expect(git(bare, 'ls-tree', '--name-only', 'main')).toContain('f.txt');
    expect(git(bare, 'branch', '--list', 'feature').trim()).toBe('');
    expect(() => gh(root, work, 'pr', 'merge', '1')).toThrow();
  });

  it('pre-receive hook으로 push 거부를 주입·해제', () => {
    const bare = createBareOrigin();
    const work = cloneOrigin(bare, path.join(tmp('hook-work'), 'w'));
    fs.writeFileSync(path.join(work, 'x.txt'), 'x');
    git(work, 'add', '-A');
    git(work, '-c', 'user.name=t', '-c', 'user.email=t@e.invalid', 'commit', '-q', '-m', 'x');
    rejectPushes(bare, 'denied-by-hook');
    const r = spawnSync('git', ['push', 'origin', 'HEAD:main'], { cwd: work, encoding: 'utf8' });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain('denied-by-hook');
    allowPushes(bare);
    expect(() => git(work, 'push', '-q', 'origin', 'HEAD:main')).not.toThrow();
  });
});
