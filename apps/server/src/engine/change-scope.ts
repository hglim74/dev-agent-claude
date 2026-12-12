import path from 'node:path';
import { Masker } from '../config/secrets/index.js';

// 08 3.1절·11 SEC-21·SEC-27 ③·SEC-33: AI가 바꾼 파일이 작업 종류별 허용 범위 안인지 검사한다.
// 판정 순서 7번(08 7.1절)의 입력이다. 불합격이면 호출자가 변경을 되돌리고 run을 `failed`로 처리한다.
// 순수 함수: Git에서 변경 목록·추가된 줄을 모으는 일은 호출자(Step 21)가 한다.

/** 어떤 작업 종류에서도 AI가 바꿀 수 없는 경로(SEC-21) */
const ALWAYS_FORBIDDEN: readonly { re: RegExp; label: string }[] = [
  { re: /^\.claude(\/|$)/, label: '.claude/**' },
  { re: /^\.mcp\.json$/, label: '.mcp.json' },
  { re: /^\.github\/workflows(\/|$)/, label: '.github/workflows/**' },
  { re: /^\.git(\/|$)/, label: '.git' },
];

type Rule = { kind: 'none' } | { kind: 'allow'; prefixes: readonly string[] } | { kind: 'all' };

/** 08 3.1절 "파일 변경 허용 범위" 열. `prefixes`의 `/`로 끝나는 항목은 폴더, 아니면 정확히 그 파일 */
const SCOPE_BY_JOB: Readonly<Record<string, Rule>> = {
  claude_init: { kind: 'allow', prefixes: ['CLAUDE.md'] },
  import_claude_md: { kind: 'allow', prefixes: ['CLAUDE.md'] },
  analyze: { kind: 'none' },
  spec_plan: { kind: 'none' },
  spec_doc: { kind: 'allow', prefixes: ['spec/', 'decisions.md'] },
  spec_cross_check: { kind: 'allow', prefixes: ['spec/', 'decisions.md'] },
  spec_optimize: { kind: 'allow', prefixes: ['spec/', 'decisions.md'] },
  impl_plan: { kind: 'allow', prefixes: ['decisions.md'] },
  implement: { kind: 'all' },
  guide: { kind: 'allow', prefixes: ['docs/', 'spec/', 'decisions.md'] },
  failure_analysis: { kind: 'none' },
};

/** `implement`에서도 AI가 바꾸면 안 되는 서버 관리 파일(08 3.1절) */
const IMPLEMENT_EXCLUDED = new Set(['plan.md', 'spec-plan.md']);

export interface ChangedFile {
  /** 작업 폴더 기준 상대 경로(`/` 구분). 이름이 바뀐 경우 새 경로 */
  path: string;
  /** 이름 변경 전 경로(있으면 이 경로도 허용 범위여야 한다) */
  oldPath?: string;
}

export interface AddedLine {
  path: string;
  /** 새 파일 기준 줄 번호(1부터) */
  line: number;
  text: string;
}

export type ViolationRule =
  | 'unknown_job_kind'
  | 'invalid_path'
  | 'forbidden_path'
  | 'outside_scope'
  | 'managed_file'
  | 'secret_token';

export interface ScopeViolation {
  rule: ViolationRule;
  path: string;
  /** `secret_token`만: 줄 번호 */
  line?: number;
  /** 사람이 읽는 설명. 비밀값 원문은 넣지 않는다. */
  message: string;
}

export interface ChangeScopeInput {
  jobKind: string;
  files: readonly ChangedFile[];
  /** 추가된 줄(SEC-33). 없으면 토큰 검사를 건너뛴다. */
  addedLines?: readonly AddedLine[];
  /** 서버가 아는 비밀값까지 검사하려면 주입(기본: 패턴만) */
  masker?: Masker;
}

export interface ChangeScopeResult {
  ok: boolean;
  violations: ScopeViolation[];
}

/** 상대 경로를 정규화한다. 절대 경로·`..`·빈 값이면 null */
export function normalizeRelPath(p: string): string | null {
  if (p === '' || p.includes('\0') || path.posix.isAbsolute(p)) return null;
  const n = path.posix.normalize(p.replace(/\\/g, '/'));
  if (n === '.' || n === '..' || n.startsWith('../')) return null;
  return n.replace(/\/+$/, '');
}

function matchesPrefix(rel: string, prefix: string): boolean {
  return prefix.endsWith('/') ? rel.startsWith(prefix) : rel === prefix;
}

function checkPath(jobKind: string, rule: Rule, raw: string): ScopeViolation | null {
  const rel = normalizeRelPath(raw);
  if (rel === null) {
    return {
      rule: 'invalid_path',
      path: raw,
      message: '작업 폴더 밖이거나 올바르지 않은 경로입니다.',
    };
  }
  // 대소문자만 다른 경로로 우회하지 못하게 소문자로도 금지 목록을 본다.
  const lower = rel.toLowerCase();
  for (const f of ALWAYS_FORBIDDEN) {
    if (f.re.test(rel) || f.re.test(lower)) {
      return { rule: 'forbidden_path', path: rel, message: `${f.label}는 AI가 바꿀 수 없습니다.` };
    }
  }
  if (rule.kind === 'none') {
    return {
      rule: 'outside_scope',
      path: rel,
      message: `${jobKind} 작업은 파일을 바꿀 수 없습니다.`,
    };
  }
  if (rule.kind === 'all') {
    if (IMPLEMENT_EXCLUDED.has(rel)) {
      return { rule: 'managed_file', path: rel, message: `${rel}는 서버가 관리하는 파일입니다.` };
    }
    return null;
  }
  if (!rule.prefixes.some((p) => matchesPrefix(rel, p))) {
    return {
      rule: 'outside_scope',
      path: rel,
      message: `${jobKind} 작업의 허용 범위(${rule.prefixes.join(', ')}) 밖입니다.`,
    };
  }
  return null;
}

export function checkChangeScope(input: ChangeScopeInput): ChangeScopeResult {
  const rule = SCOPE_BY_JOB[input.jobKind];
  if (rule === undefined) {
    return {
      ok: false,
      violations: [
        { rule: 'unknown_job_kind', path: '', message: `알 수 없는 작업 종류: ${input.jobKind}` },
      ],
    };
  }
  const violations: ScopeViolation[] = [];
  for (const f of input.files) {
    const v = checkPath(input.jobKind, rule, f.path);
    if (v) violations.push(v);
    if (f.oldPath !== undefined) {
      const o = checkPath(input.jobKind, rule, f.oldPath);
      if (o) violations.push(o);
    }
  }
  const masker = input.masker ?? new Masker();
  for (const l of input.addedLines ?? []) {
    // 마스킹 결과가 달라지면 SEC-32 ①·②에 걸린 것이다. 원문은 메시지에 쓰지 않는다(파일명·줄 번호만).
    if (masker.mask(l.text) !== l.text) {
      violations.push({
        rule: 'secret_token',
        path: normalizeRelPath(l.path) ?? l.path,
        line: l.line,
        message: '비밀값으로 보이는 문자열이 추가되었습니다.',
      });
    }
  }
  return { ok: violations.length === 0, violations };
}

/** 코멘트·알림용 요약(경로와 줄 번호만, 최대 `max`건) */
export function summarizeViolations(violations: readonly ScopeViolation[], max = 10): string {
  const lines = violations.slice(0, max).map((v) => {
    const where = v.line !== undefined ? `${v.path}:${v.line}` : v.path;
    return where === '' ? v.message : `${where} — ${v.message}`;
  });
  if (violations.length > max) lines.push(`… 외 ${violations.length - max}건`);
  return lines.join('\n');
}
