import { describe, expect, it } from 'vitest';
import { checkChangeScope, normalizeRelPath, summarizeViolations } from './change-scope.js';

const files = (...p: string[]) => p.map((path) => ({ path }));

describe('변경 범위 검사 (SEC-21·08 3.1절)', () => {
  it('허용 범위 안의 변경은 통과한다', () => {
    expect(
      checkChangeScope({ jobKind: 'spec_doc', files: files('spec/a.md', 'decisions.md') }).ok,
    ).toBe(true);
    expect(
      checkChangeScope({ jobKind: 'guide', files: files('docs/x/y.md', 'spec/z.md') }).ok,
    ).toBe(true);
    expect(checkChangeScope({ jobKind: 'claude_init', files: files('CLAUDE.md') }).ok).toBe(true);
    expect(checkChangeScope({ jobKind: 'impl_plan', files: files('decisions.md') }).ok).toBe(true);
    expect(
      checkChangeScope({ jobKind: 'implement', files: files('src/a.ts', 'docs/b.md') }).ok,
    ).toBe(true);
    expect(checkChangeScope({ jobKind: 'analyze', files: [] }).ok).toBe(true);
  });

  it('허용 범위 밖은 불합격이다', () => {
    const r = checkChangeScope({ jobKind: 'spec_doc', files: files('src/a.ts', 'spec-x/a.md') });
    expect(r.ok).toBe(false);
    expect(r.violations.map((v) => v.rule)).toEqual(['outside_scope', 'outside_scope']);
    expect(checkChangeScope({ jobKind: 'analyze', files: files('a.txt') }).ok).toBe(false);
    expect(checkChangeScope({ jobKind: 'failure_analysis', files: files('a.txt') }).ok).toBe(false);
    expect(checkChangeScope({ jobKind: 'claude_init', files: files('CLAUDE.md.bak') }).ok).toBe(
      false,
    );
  });

  it('.claude/**, .mcp.json, workflow 파일은 어떤 작업에서도 불합격이다', () => {
    for (const p of [
      '.claude/settings.json',
      '.claude/hooks/x.sh',
      '.mcp.json',
      '.github/workflows/ci.yml',
      '.git/hooks/pre-push',
    ]) {
      const r = checkChangeScope({ jobKind: 'implement', files: files(p) });
      expect(r.ok, p).toBe(false);
      expect(r.violations[0]?.rule).toBe('forbidden_path');
    }
    // 대소문자·`./`·중복 슬래시 우회
    for (const p of ['.Claude/x', './.mcp.json', '.github//workflows/a.yml', 'a/../.claude/x']) {
      expect(checkChangeScope({ jobKind: 'implement', files: files(p) }).ok, p).toBe(false);
    }
    // 이름 변경은 옛 경로도 본다
    const r = checkChangeScope({
      jobKind: 'implement',
      files: [{ path: 'src/a.ts', oldPath: '.mcp.json' }],
    });
    expect(r.ok).toBe(false);
  });

  it('.github/workflows 밖의 .github 파일은 implement에서 허용한다', () => {
    expect(
      checkChangeScope({ jobKind: 'implement', files: files('.github/ISSUE_TEMPLATE/a.md') }).ok,
    ).toBe(true);
  });

  it('implement도 plan.md·spec-plan.md는 바꿀 수 없다(루트만)', () => {
    const r = checkChangeScope({ jobKind: 'implement', files: files('plan.md', 'spec-plan.md') });
    expect(r.violations.map((v) => v.rule)).toEqual(['managed_file', 'managed_file']);
    expect(checkChangeScope({ jobKind: 'implement', files: files('docs/plan.md') }).ok).toBe(true);
  });

  it('작업 폴더 밖·절대 경로는 불합격이다', () => {
    for (const p of ['../x', '/etc/passwd', '', 'a\0b']) {
      expect(
        checkChangeScope({ jobKind: 'implement', files: files(p) }).violations[0]?.rule,
        p,
      ).toBe('invalid_path');
    }
  });

  it('알 수 없는 작업 종류는 불합격이다', () => {
    expect(checkChangeScope({ jobKind: 'build', files: [] }).violations[0]?.rule).toBe(
      'unknown_job_kind',
    );
  });

  it('추가된 줄의 토큰 문자열은 불합격이고 메시지에 원문이 없다 (SEC-33)', () => {
    const token = 'ghp_' + 'a'.repeat(30);
    const r = checkChangeScope({
      jobKind: 'implement',
      files: files('src/a.ts'),
      addedLines: [
        { path: 'src/a.ts', line: 3, text: 'const ok = 1;' },
        { path: 'src/a.ts', line: 7, text: `const t = "${token}";` },
      ],
    });
    expect(r.ok).toBe(false);
    expect(r.violations).toHaveLength(1);
    expect(r.violations[0]).toMatchObject({ rule: 'secret_token', path: 'src/a.ts', line: 7 });
    const text = JSON.stringify(r) + summarizeViolations(r.violations);
    expect(text).not.toContain(token);
    expect(summarizeViolations(r.violations)).toContain('src/a.ts:7');
  });

  it('주입한 Masker의 알려진 비밀값도 잡는다', async () => {
    const { Masker } = await import('../config/secrets/index.js');
    const r = checkChangeScope({
      jobKind: 'implement',
      files: [],
      masker: new Masker(['s3cr3t-value-123']),
      addedLines: [{ path: 'a.env', line: 1, text: 'X=s3cr3t-value-123' }],
    });
    expect(r.ok).toBe(false);
  });

  it('요약은 최대 건수까지만 보여준다', () => {
    const r = checkChangeScope({
      jobKind: 'analyze',
      files: files(...Array.from({ length: 12 }, (_, i) => `f${i}`)),
    });
    expect(summarizeViolations(r.violations, 3).split('\n')).toHaveLength(4);
    expect(summarizeViolations(r.violations, 3)).toContain('외 9건');
  });

  it('경로 정규화', () => {
    expect(normalizeRelPath('a//b/./c/')).toBe('a/b/c');
    expect(normalizeRelPath('a\\b')).toBe('a/b');
    expect(normalizeRelPath('..')).toBeNull();
  });
});
