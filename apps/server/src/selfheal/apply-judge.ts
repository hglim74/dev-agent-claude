import type { Grade } from '@devserver/shared';
import type { GitCli } from '../adapters/git/index.js';

// 21 7절: 운영 자동 반영 판정(AA-1~AA-8). AI의 판단은 쓰지 않는다.
// 판정 규칙(보호 영역·크기 상한)은 후보 버전이 아니라 **실행 중인 코드**의 것을 쓴다.

export const AA_IDS = ['AA-1', 'AA-2', 'AA-3', 'AA-4', 'AA-5', 'AA-6', 'AA-7', 'AA-8'] as const;
export type AaId = (typeof AA_IDS)[number];

/** AA-5 크기 상한 */
export const MAX_SOURCE_FILES = 5;
export const MAX_SOURCE_LINES = 150;
export const MAX_TEST_LINES = 300;

// ---- 보호 영역(21 7.2절) ----

const S = 'apps/server/src';

/** 보호 영역 경로 패턴. `**` 접미는 하위 전부, 그 외는 정확히 일치. */
export const PROTECTED_PATTERNS: readonly { area: string; test: (p: string) => boolean }[] = [
  { area: '인증·권한', test: (p) => under(p, `${S}/http/auth`) || under(p, `${S}/http/security`) },
  {
    area: '샌드박스·외부 실행',
    test: (p) => ['sandbox', 'ai', 'git', 'deploy'].some((d) => under(p, `${S}/adapters/${d}`)),
  },
  { area: '비밀값·마스킹·설정', test: (p) => under(p, `${S}/config`) },
  { area: '마이그레이션·DB 스키마', test: (p) => under(p, `${S}/db`) },
  {
    area: '업데이트·감지·등급',
    test: (p) =>
      under(p, `${S}/update`) ||
      under(p, `${S}/selfheal`) ||
      p === `${S}/main.ts` ||
      under(p, 'deploy'),
  },
  { area: 'AI 지시', test: (p) => under(p, `${S}/prompts`) },
  {
    area: '빌드·실행 설정',
    test: (p) => {
      const base = p.slice(p.lastIndexOf('/') + 1);
      return (
        base === 'package.json' ||
        base === 'package-lock.json' ||
        base === 'npm-shrinkwrap.json' ||
        base === 'yarn.lock' ||
        base === 'pnpm-lock.yaml' ||
        /^tsconfig.*\.json$/.test(base) ||
        /^vitest[^/]*\.config\.[cm]?[jt]s$/.test(base) ||
        /^playwright[^/]*\.config\.[cm]?[jt]s$/.test(base) ||
        under(p, '.github') ||
        under(p, '.claude') ||
        p === '.mcp.json'
      );
    },
  },
  { area: '기존 스크립트', test: (p) => p.endsWith('.bash') },
];

function under(p: string, dir: string): boolean {
  return p === dir || p.startsWith(`${dir}/`);
}

export function protectedAreaOf(path: string): string | null {
  for (const a of PROTECTED_PATTERNS) if (a.test(path)) return a.area;
  return null;
}

/** 시험 파일: `*.test.*`·`*.spec.*`·`test/`·`tests/`·`__tests__/`·`e2e/` 폴더 */
export function isTestFile(path: string): boolean {
  return (
    /\.(test|spec)\.[cm]?[jt]sx?$/.test(path) || /(^|\/)(test|tests|__tests__|e2e)\//.test(path)
  );
}

/** 마이그레이션·스키마 변경으로 보는 경로 */
export function isMigrationPath(path: string): boolean {
  return (
    /(^|\/)migrations?\//.test(path) ||
    /(^|\/)db\/schema(\/|\.)/.test(path) ||
    /\.sql$/.test(path) ||
    /(^|\/)drizzle\.config\./.test(path)
  );
}

// ---- 판정 입력 ----

export interface ChangedFile {
  path: string;
  /** git `--raw`의 상태 문자(A·M·D·R·C·T) */
  status: string;
  added: number;
  deleted: number;
  binary: boolean;
}

export interface CommandResult {
  /** 명령이 비어 있으면 `'empty'`, 실행하지 못했으면 `null` */
  exitCode: number | 'empty' | null;
}

export interface ApplyFacts {
  /** 서버 판정 등급과 현재 등급 */
  serverGrade: Grade | null;
  grade: Grade | null;
  fixGeneration: number;
  /** 마지막 반영 후 24시간 안의 재발 여부 */
  recurredWithin24h: boolean;
  /** 롤백 이력으로 같은 지문의 자동 반영이 금지됨(21 8.3절) */
  fingerprintBlocked: boolean;
  autoApplyEnabled: boolean;
  updaterOk: boolean;
  /** 지난 1시간·24시간의 자동 반영 횟수, 24시간의 롤백 횟수 */
  autoApplied1h: number;
  autoApplied24h: number;
  rollbacks24h: number;
  /** `M`의 첫 번째 부모 == `C` */
  firstParentIsRunning: boolean;
  files: ChangedFile[];
  /** 시험 파일에서 삭제된 시험, 추가된 `.skip`·`.only` */
  testTamper: string[];
  verify: CommandResult;
  test: CommandResult;
  build: CommandResult;
}

export interface ConditionResult {
  id: AaId;
  pass: boolean;
  /** 사람이 읽는 근거(불충족일 때는 이유) */
  detail: string;
}

export interface ApplyJudgement {
  auto: boolean;
  conditions: ConditionResult[];
  failed: AaId[];
  /** 보호 영역을 바꾼 파일(승인 화면에서 따로 확인, SD-3) */
  protectedFiles: { path: string; area: string }[];
  hasMigration: boolean;
  /** 승인 화면용: 시험 제외 변경 크기 */
  size: { sourceFiles: number; sourceLines: number; testLines: number };
}

export const AUTO_APPLY_MAX_PER_HOUR = 1;
export const AUTO_APPLY_MAX_PER_DAY = 3;
export const AUTO_ROLLBACK_MAX_PER_DAY = 2;

const isLow = (g: Grade | null): boolean => g === 'low';

function cmdOk(c: CommandResult): boolean {
  return c.exitCode === 0;
}

function cmdText(name: string, c: CommandResult): string {
  if (c.exitCode === 0) return `${name} 통과`;
  if (c.exitCode === 'empty') return `${name} 명령이 비어 있음`;
  if (c.exitCode === null) return `${name}을(를) 실행하지 못함`;
  return `${name} 종료 코드 ${c.exitCode}`;
}

/** 순수 판정. 8개 조건을 모두 평가하고(조기 종료 없음) 결과를 코멘트에 남길 수 있게 돌려준다. */
export function judgeApply(f: ApplyFacts): ApplyJudgement {
  const out: ConditionResult[] = [];
  const add = (id: AaId, pass: boolean, detail: string): void => {
    out.push({ id, pass, detail });
  };

  // AA-1
  {
    const reasons: string[] = [];
    if (!isLow(f.serverGrade))
      reasons.push(`서버 판정 등급이 "낮음"이 아님(${f.serverGrade ?? '없음'})`);
    if (!isLow(f.grade)) reasons.push(`현재 등급이 "낮음"이 아님(${f.grade ?? '없음'})`);
    if (f.fixGeneration > 1) reasons.push(`수정 세대 ${f.fixGeneration}`);
    if (f.recurredWithin24h) reasons.push('반영 후 24시간 안의 재발');
    if (f.fingerprintBlocked) reasons.push('롤백 이력으로 이 지문의 자동 반영 금지');
    add(
      'AA-1',
      reasons.length === 0,
      reasons.length === 0 ? '낮음·세대 0~1·재발 아님' : reasons.join(', '),
    );
  }

  // AA-2
  {
    const reasons: string[] = [];
    if (!f.autoApplyEnabled) reasons.push('selfHeal.autoApply=false');
    if (!f.updaterOk) reasons.push('업데이트 프로세스가 설치·정상이 아님');
    if (f.autoApplied1h >= AUTO_APPLY_MAX_PER_HOUR) {
      reasons.push(`1시간 자동 반영 ${f.autoApplied1h}회(상한 ${AUTO_APPLY_MAX_PER_HOUR})`);
    }
    if (f.autoApplied24h >= AUTO_APPLY_MAX_PER_DAY) {
      reasons.push(`24시간 자동 반영 ${f.autoApplied24h}회(상한 ${AUTO_APPLY_MAX_PER_DAY})`);
    }
    if (f.rollbacks24h >= AUTO_ROLLBACK_MAX_PER_DAY) {
      reasons.push(`24시간 롤백 ${f.rollbacks24h}회`);
    }
    add('AA-2', reasons.length === 0, reasons.length === 0 ? '자동 반영 가능' : reasons.join(', '));
  }

  // AA-3
  add(
    'AA-3',
    f.firstParentIsRunning,
    f.firstParentIsRunning
      ? '머지 commit의 첫 번째 부모가 실행 중 버전'
      : '실행 중 버전 이후 다른 변경이 섞임(첫 번째 부모가 실행 중 commit이 아님)',
  );

  // AA-4
  const prot = f.files
    .map((x) => ({ path: x.path, area: protectedAreaOf(x.path) }))
    .filter((x): x is { path: string; area: string } => x.area !== null);
  add(
    'AA-4',
    prot.length === 0,
    prot.length === 0
      ? '보호 영역 변경 없음'
      : `보호 영역 변경 ${prot.length}개: ${prot
          .slice(0, 5)
          .map((x) => x.path)
          .join(', ')}${prot.length > 5 ? ' 외' : ''}`,
  );

  // AA-5
  const src = f.files.filter((x) => !isTestFile(x.path));
  const tst = f.files.filter((x) => isTestFile(x.path));
  const sourceLines = src.reduce((a, x) => a + x.added + x.deleted, 0);
  const testLines = tst.reduce((a, x) => a + x.added + x.deleted, 0);
  {
    const reasons: string[] = [];
    if (src.length > MAX_SOURCE_FILES)
      reasons.push(`시험 제외 ${src.length}개 파일(상한 ${MAX_SOURCE_FILES})`);
    if (sourceLines > MAX_SOURCE_LINES)
      reasons.push(`시험 제외 ${sourceLines}줄(상한 ${MAX_SOURCE_LINES})`);
    if (testLines > MAX_TEST_LINES) reasons.push(`시험 ${testLines}줄(상한 ${MAX_TEST_LINES})`);
    add(
      'AA-5',
      reasons.length === 0,
      reasons.length === 0
        ? `시험 제외 ${src.length}개 파일·${sourceLines}줄, 시험 ${testLines}줄`
        : reasons.join(', '),
    );
  }

  // AA-6
  const migration = f.files.filter((x) => isMigrationPath(x.path));
  {
    const reasons: string[] = [];
    if (migration.length > 0) reasons.push(`마이그레이션·스키마 ${migration.length}개`);
    const pkg = f.files.filter((x) =>
      /(^|\/)(package\.json|package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml)$/.test(
        x.path,
      ),
    );
    if (pkg.length > 0) reasons.push(`package.json·lock ${pkg.length}개`);
    const del = f.files.filter((x) => x.status.startsWith('D') || x.status.startsWith('R'));
    if (del.length > 0) reasons.push(`삭제·이름 변경 ${del.length}개`);
    const bin = f.files.filter((x) => x.binary);
    if (bin.length > 0) reasons.push(`바이너리 ${bin.length}개`);
    const spec = f.files.filter((x) => x.path === 'spec' || x.path.startsWith('spec/'));
    if (spec.length > 0) reasons.push(`spec/ 변경 ${spec.length}개`);
    add('AA-6', reasons.length === 0, reasons.length === 0 ? '해당 변경 없음' : reasons.join(', '));
  }

  // AA-7
  {
    const reasons: string[] = [];
    const touched = tst.filter((x) => x.status.startsWith('A') || x.status.startsWith('M'));
    if (touched.length === 0) reasons.push('추가·수정된 시험 파일 없음');
    if (tst.some((x) => x.status.startsWith('D'))) reasons.push('시험 파일 삭제');
    reasons.push(...f.testTamper);
    add(
      'AA-7',
      reasons.length === 0,
      reasons.length === 0 ? `시험 파일 ${touched.length}개 추가·수정` : reasons.join(', '),
    );
  }

  // AA-8
  {
    const bad = [
      ...(cmdOk(f.verify) ? [] : [cmdText('verifyCommand', f.verify)]),
      ...(cmdOk(f.test) ? [] : [cmdText('testCommand', f.test)]),
      ...(cmdOk(f.build) ? [] : [cmdText('buildCommand', f.build)]),
    ];
    add(
      'AA-8',
      bad.length === 0,
      bad.length === 0 ? 'verify·test·build 모두 종료 코드 0' : bad.join(', '),
    );
  }

  const failed = out.filter((c) => !c.pass).map((c) => c.id);
  return {
    auto: failed.length === 0,
    conditions: out,
    failed,
    protectedFiles: prot,
    hasMigration: migration.length > 0,
    size: { sourceFiles: src.length, sourceLines, testLines },
  };
}

/** 판정 결과를 티켓 코멘트용 마크다운으로 만든다. */
export function formatJudgement(j: ApplyJudgement): string {
  const lines = j.conditions.map((c) => `- ${c.pass ? '✅' : '❌'} ${c.id}: ${c.detail}`);
  return [
    j.auto
      ? '운영 반영 판정: 자동 반영 조건을 모두 충족했습니다.'
      : `운영 반영 판정: 불충족 ${j.failed.join(', ')} — 관리자 승인이 필요합니다.`,
    '',
    ...lines,
  ].join('\n');
}

// ---- git 사실 수집(읽기 전용) ----

const SKIP_ONLY =
  /(^|[^A-Za-z0-9_])(?:(?:it|test|describe|suite)\.(?:skip|only)|x(?:it|describe|test)|fit|fdescribe)\s*(?:\(|\.)/;

/**
 * `C..M`의 변경 파일·줄 수·시험 훼손을 읽는다. 첫 번째 부모 검사는 `M^1 == C`.
 * `C`는 실행 중 버전의 commit이다.
 */
export async function collectApplyFacts(
  git: GitCli,
  cwd: string,
  c: string,
  m: string,
): Promise<{ firstParentIsRunning: boolean; files: ChangedFile[]; testTamper: string[] }> {
  const parent = (
    await git.run(cwd, ['rev-parse', '--verify', '--quiet', `${m}^1`], { allowFailure: true })
  ).stdout.trim();
  const full = (
    await git.run(cwd, ['rev-parse', '--verify', '--quiet', `${c}^{commit}`], {
      allowFailure: true,
    })
  ).stdout.trim();
  const firstParentIsRunning = parent !== '' && full !== '' && parent === full;

  const raw = await git.run(cwd, ['diff', '--raw', '--numstat', '-M', '-z', '--no-color', c, m]);
  const files = parseRawNumstat(raw.stdout);

  const testTamper: string[] = [];
  const testPaths = files
    .filter((x) => isTestFile(x.path) && !x.binary && !x.status.startsWith('D'))
    .map((x) => x.path);
  if (testPaths.length > 0) {
    const patch = await git.run(cwd, ['diff', '-U0', '--no-color', c, m, '--', ...testPaths], {
      allowFailure: true,
    });
    let current = '';
    const added = new Set<string>();
    for (const line of patch.stdout.split('\n')) {
      if (line.startsWith('+++ b/')) current = line.slice(6);
      else if (line.startsWith('+') && !line.startsWith('+++') && SKIP_ONLY.test(line)) {
        added.add(current);
      }
    }
    for (const p of added) testTamper.push(`시험 ${p}에 .skip·.only 추가`);
  }
  return { firstParentIsRunning, files, testTamper };
}

/** `git diff --raw --numstat -z` 출력 해석(두 형식이 섞여 나온다). */
export function parseRawNumstat(stdout: string): ChangedFile[] {
  const parts = stdout.split('\0');
  const status = new Map<string, string>();
  const stats: { path: string; added: number; deleted: number; binary: boolean }[] = [];
  let i = 0;
  while (i < parts.length) {
    const tok = parts[i] ?? '';
    if (tok === '') {
      i += 1;
      continue;
    }
    if (tok.startsWith(':')) {
      // `:100644 100644 sha sha M` 다음에 경로(이름 변경·복사면 두 개)
      const st = tok.split(' ').pop() ?? 'M';
      const first = parts[i + 1] ?? '';
      if (st.startsWith('R') || st.startsWith('C')) {
        const second = parts[i + 2] ?? '';
        status.set(second, st);
        i += 3;
      } else {
        status.set(first, st);
        i += 2;
      }
      continue;
    }
    // numstat: `added\tdeleted\tpath` (이름 변경은 path가 비고 뒤에 두 경로)
    const m = /^(\d+|-)\t(\d+|-)\t(.*)$/.exec(tok);
    if (m) {
      const binary = m[1] === '-';
      let path = m[3] ?? '';
      let adv = 1;
      if (path === '') {
        path = parts[i + 2] ?? '';
        adv = 3;
      }
      stats.push({
        path,
        added: binary ? 0 : Number(m[1]),
        deleted: binary ? 0 : Number(m[2]),
        binary,
      });
      i += adv;
      continue;
    }
    i += 1;
  }
  const seen = new Set<string>();
  const files: ChangedFile[] = [];
  for (const s of stats) {
    seen.add(s.path);
    files.push({ ...s, status: status.get(s.path) ?? 'M' });
  }
  for (const [p, st] of status) {
    if (!seen.has(p)) files.push({ path: p, status: st, added: 0, deleted: 0, binary: false });
  }
  return files;
}
