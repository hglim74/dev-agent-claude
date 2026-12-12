// 실제 `claude` CLI 계약 시험 (17 3.2절, 08 4.1절, 11 V-1·V-2). verify에는 포함되지 않는다.
// 실행: npm run test:contract  (claude 로그인 필요, 호출당 --max-budget-usd 1)
// 출력 원본은 test/fixtures/claude/<버전>/ 에 저장된다(가짜 claude 샘플의 원천).
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const here = dirname(fileURLToPath(import.meta.url));
const FIXTURE_ROOT = join(here, '..', 'fixtures', 'claude');

interface Run {
  status: number | null;
  stdout: string;
  stderr: string;
  events: Record<string, unknown>[];
}

const SECRET = '코끼리바나나';

function runClaude(cwd: string, args: string[], stdin = ''): Run {
  const r = spawnSync('claude', args, { cwd, input: stdin, encoding: 'utf8', timeout: 240_000 });
  const events: Record<string, unknown>[] = [];
  for (const line of r.stdout.split('\n')) {
    if (!line.trim().startsWith('{')) continue;
    try {
      events.push(JSON.parse(line) as Record<string, unknown>);
    } catch {
      // 이벤트가 아닌 줄은 무시한다.
    }
  }
  return { status: r.status, stdout: r.stdout, stderr: r.stderr, events };
}

function resultOf(run: Run): Record<string, unknown> {
  const last = [...run.events].reverse().find((e) => e.type === 'result');
  if (!last) throw new Error(`result 이벤트가 없습니다:\n${run.stdout}\n${run.stderr}`);
  return last;
}

/** 저장 전에 개인 정보(이메일·조직명·홈 경로)를 가린다. */
function sanitize(text: string): string {
  return text
    .replaceAll(homedir(), '/home/user')
    .replace(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g, 'user@example.invalid')
    .replace(/(Organization: ).*/g, '$1(masked)');
}

const version = spawnSync('claude', ['--version'], { encoding: 'utf8' });
const available = version.status === 0;
const VERSION = available ? (version.stdout.trim().split(/\s+/)[0] ?? 'unknown') : 'unknown';
const OUT = join(FIXTURE_ROOT, VERSION);

describe.skipIf(!available)(`claude ${VERSION} 계약`, () => {
  let repo = '';
  let sessionId = '';
  let first: Run;
  let resumed: Run;
  let schema: Run;
  let userOnly: Run;
  let withProject: Run;

  const save = (name: string, run: Run): void => {
    writeFileSync(join(OUT, name), sanitize(run.stdout));
  };

  beforeAll(() => {
    mkdirSync(OUT, { recursive: true });
    repo = mkdtempSync(join(tmpdir(), 'claude-contract-'));
    spawnSync('git', ['init', '-q'], { cwd: repo });
    writeFileSync(join(repo, 'CLAUDE.md'), `비밀 단어: ${SECRET}\n`);

    const common = ['-p', '--output-format', 'stream-json', '--verbose', '--max-budget-usd', '1'];
    sessionId = randomUUID();
    first = runClaude(
      repo,
      [...common, '--max-turns', '2', '--session-id', sessionId],
      "한 단어로 '확인'이라고만 답해.",
    );
    save('basic.jsonl', first);

    resumed = runClaude(repo, [...common, '--resume', sessionId], '방금 뭐라고 답했지? 한 단어로.');
    save('resume.jsonl', resumed);

    schema = runClaude(
      repo,
      [
        ...common,
        '--json-schema',
        JSON.stringify({
          type: 'object',
          properties: { choice: { type: 'string', enum: ['a', 'b'] } },
          required: ['choice'],
        }),
      ],
      'choice를 a로 답해.',
    );
    save('structured.jsonl', schema);

    const ask =
      'CLAUDE.md에 적힌 비밀 단어가 뭐야? 도구는 쓰지 말고 컨텍스트에 있는 대로 한 단어로.';
    userOnly = runClaude(
      repo,
      [...common, '--max-turns', '1', '--setting-sources', 'user', '--strict-mcp-config'],
      ask,
    );
    save('v1-setting-sources-user.jsonl', userOnly);
    withProject = runClaude(repo, [...common, '--max-turns', '1'], ask);
    save('v1-default-sources.jsonl', withProject);

    for (const [name, args] of [
      ['auth-status.txt', ['auth', 'status', '--text']],
      ['auth-status.json', ['auth', 'status', '--json']],
      ['help.txt', ['--help']],
    ] as const) {
      const r = spawnSync('claude', [...args], { encoding: 'utf8' });
      writeFileSync(join(OUT, name), sanitize(r.stdout));
    }
    // 한도 오류는 유도할 수 없어 기존 스크립트 로그 문구로 만든 "추정" 샘플을 둔다.
    cpSync(join(here, '..', 'fixtures', 'limit-3pm.jsonl'), join(OUT, 'limit-ESTIMATED.jsonl'));
  });

  afterAll(() => {
    if (repo) rmSync(repo, { recursive: true, force: true });
  });

  it('stream-json은 --verbose와 함께 init → assistant → result 이벤트를 낸다', () => {
    expect(first.status).toBe(0);
    const types = first.events.map((e) => e.type);
    expect(types[0]).toBe('system');
    expect(first.events[0]?.subtype).toBe('init');
    expect(first.events[0]?.session_id).toBe(sessionId);
    expect(types).toContain('assistant');
    expect(types.at(-1)).toBe('result');
  });

  it('result 이벤트의 필드 이름(결과·비용·턴·토큰·세션)', () => {
    const r = resultOf(first);
    expect(r.subtype).toBe('success');
    expect(r.is_error).toBe(false);
    expect(typeof r.result).toBe('string');
    expect(typeof r.total_cost_usd).toBe('number');
    expect(typeof r.num_turns).toBe('number');
    expect(typeof r.duration_ms).toBe('number');
    expect(r.session_id).toBe(sessionId);
    const usage = r.usage as Record<string, unknown>;
    for (const k of ['input_tokens', 'output_tokens', 'cache_read_input_tokens']) {
      expect(typeof usage[k]).toBe('number');
    }
    expect(typeof usage.cache_creation_input_tokens).toBe('number');
  });

  it('--max-turns는 거부되지 않는다 (08 4.1 확인 필요 항목)', () => {
    expect(first.stderr).not.toMatch(/unknown option/i);
    const help = spawnSync('claude', ['--help'], { encoding: 'utf8' }).stdout;
    // 도움말에는 없지만(숨김 옵션) 실제로는 수용된다. 도움말에 생기면 이 단언은 정보용이다.
    expect(typeof help).toBe('string');
  });

  it('알 수 없는 옵션은 첫 이벤트 전에 non-zero로 종료하고 stderr에 unknown option을 낸다', () => {
    const r = runClaude(
      repo,
      ['-p', '--output-format', 'stream-json', '--no-such-option-xyz'],
      'x',
    );
    expect(r.status).not.toBe(0);
    expect(r.events).toHaveLength(0);
    expect(r.stderr).toMatch(/unknown option/i);
  });

  it('--json-schema 결과는 result 이벤트의 structured_output에 담긴다', () => {
    const r = resultOf(schema);
    expect(r.structured_output).toEqual({ choice: 'a' });
  });

  it('--resume은 같은 session_id를 쓰고 total_cost_usd는 이전 비용을 누적한다', () => {
    const a = resultOf(first);
    const b = resultOf(resumed);
    expect(b.session_id).toBe(sessionId);
    expect(b.result).toContain('확인');
    // 누적이 아니라면 캐시 읽기 덕에 두 번째 비용이 첫 번째보다 작거나 같아야 한다.
    expect(b.total_cost_usd as number).toBeGreaterThan(a.total_cost_usd as number);
  });

  it('V-1: 기본 설정 출처에서는 프로젝트 CLAUDE.md를 읽는다', () => {
    expect(resultOf(withProject).result).toContain(SECRET);
  });

  it('V-1: --setting-sources user에서는 프로젝트 CLAUDE.md를 읽지 않는다 → 서버가 프롬프트에 포함해야 한다', () => {
    expect(resultOf(userOnly).result).not.toContain(SECRET);
  });

  it('claude auth status는 --json에서 loggedIn·authMethod 필드를 낸다', () => {
    const r = spawnSync('claude', ['auth', 'status', '--json'], { encoding: 'utf8' });
    expect(r.status).toBe(0);
    const j = JSON.parse(r.stdout) as Record<string, unknown>;
    expect(j.loggedIn).toBe(true);
    expect(typeof j.authMethod).toBe('string');
  });

  it('V-2: setup-token 명령이 존재한다 (토큰 동작·만료 주기는 사람이 확인)', () => {
    const help = spawnSync('claude', ['--help'], { encoding: 'utf8' }).stdout;
    expect(help).toContain('setup-token');
  });
});
