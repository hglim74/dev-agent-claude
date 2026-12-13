import { describe, expect, it } from 'vitest';
import {
  isMigrationPath,
  isTestFile,
  judgeApply,
  parseRawNumstat,
  protectedAreaOf,
  type ApplyFacts,
  type ChangedFile,
} from './apply-judge.js';

const S = 'apps/server/src';
const f = (path: string, over: Partial<ChangedFile> = {}): ChangedFile => ({
  path,
  status: 'M',
  added: 10,
  deleted: 2,
  binary: false,
  ...over,
});

/** 8개 조건을 모두 통과하는 기준 입력 */
function base(over: Partial<ApplyFacts> = {}): ApplyFacts {
  return {
    serverGrade: 'low',
    grade: 'low',
    fixGeneration: 0,
    recurredWithin24h: false,
    fingerprintBlocked: false,
    autoApplyEnabled: true,
    updaterOk: true,
    autoApplied1h: 0,
    autoApplied24h: 0,
    rollbacks24h: 0,
    firstParentIsRunning: true,
    files: [f(`${S}/workflows/x.ts`), f(`${S}/workflows/x.test.ts`, { status: 'A' })],
    testTamper: [],
    verify: { exitCode: 0 },
    test: { exitCode: 0 },
    build: { exitCode: 0 },
    ...over,
  };
}

describe('자동 반영 판정 AA-1~AA-8(21 7.1절)', () => {
  it('전부 충족하면 자동 반영', () => {
    const j = judgeApply(base());
    expect(j.auto).toBe(true);
    expect(j.failed).toEqual([]);
    expect(j.conditions).toHaveLength(8);
  });

  // 17 2.2절: 8개 위반 입력이 전부 승인 대기로 간다.
  const violations: [string, Partial<ApplyFacts>, string][] = [
    ['등급이 낮음이 아님', { grade: 'medium' }, 'AA-1'],
    ['수정 세대 2', { fixGeneration: 2 }, 'AA-1'],
    ['24시간 안 재발', { recurredWithin24h: true }, 'AA-1'],
    ['롤백 이력 지문', { fingerprintBlocked: true }, 'AA-1'],
    ['autoApply 꺼짐', { autoApplyEnabled: false }, 'AA-2'],
    ['updater 없음', { updaterOk: false }, 'AA-2'],
    ['1시간 자동 반영 1회', { autoApplied1h: 1 }, 'AA-2'],
    ['24시간 자동 반영 3회', { autoApplied24h: 3 }, 'AA-2'],
    ['24시간 롤백 2회', { rollbacks24h: 2 }, 'AA-2'],
    ['미반영 commit이 섞임', { firstParentIsRunning: false }, 'AA-3'],
    ['보호 영역 변경', { files: [f(`${S}/http/auth/session.ts`), f(`${S}/x.test.ts`)] }, 'AA-4'],
    [
      '시험 제외 6개 파일',
      {
        files: [
          ...Array.from({ length: 6 }, (_, i) => f(`${S}/workflows/a${i}.ts`)),
          f(`${S}/workflows/a.test.ts`),
        ],
      },
      'AA-5',
    ],
    [
      '시험 제외 151줄',
      { files: [f(`${S}/workflows/a.ts`, { added: 151, deleted: 0 }), f(`${S}/a.test.ts`)] },
      'AA-5',
    ],
    [
      '시험 301줄',
      { files: [f(`${S}/workflows/a.ts`), f(`${S}/a.test.ts`, { added: 301, deleted: 0 })] },
      'AA-5',
    ],
    [
      '마이그레이션',
      { files: [f(`${S}/workflows/a.ts`), f('x/migrations/0002.sql'), f(`${S}/a.test.ts`)] },
      'AA-6',
    ],
    [
      'package.json 변경',
      { files: [f(`${S}/workflows/a.ts`), f('package.json'), f(`${S}/a.test.ts`)] },
      'AA-6',
    ],
    [
      '파일 삭제',
      { files: [f(`${S}/workflows/a.ts`, { status: 'D' }), f(`${S}/a.test.ts`)] },
      'AA-6',
    ],
    [
      '바이너리',
      { files: [f(`${S}/workflows/a.png`, { binary: true }), f(`${S}/a.test.ts`)] },
      'AA-6',
    ],
    ['spec 변경', { files: [f('spec/01-overview.md'), f(`${S}/a.test.ts`)] }, 'AA-6'],
    ['시험 파일 없음', { files: [f(`${S}/workflows/a.ts`)] }, 'AA-7'],
    ['.skip 추가', { testTamper: ['시험 a.test.ts에 .skip·.only 추가'] }, 'AA-7'],
    [
      '시험 파일 삭제',
      { files: [f(`${S}/workflows/a.ts`), f(`${S}/a.test.ts`, { status: 'D' })] },
      'AA-7',
    ],
    ['verify 실패', { verify: { exitCode: 1 } }, 'AA-8'],
    ['test 명령 비어 있음', { test: { exitCode: 'empty' } }, 'AA-8'],
    ['build 실행 불가', { build: { exitCode: null } }, 'AA-8'],
  ];
  it.each(violations)('불충족: %s → 승인 대기', (_name, over, id) => {
    const j = judgeApply(base(over));
    expect(j.auto).toBe(false);
    expect(j.failed).toContain(id);
  });

  it('한 조건이 불충족이어도 8개를 모두 평가해 코멘트에 남긴다', () => {
    const j = judgeApply(base({ grade: 'high', verify: { exitCode: 2 } }));
    expect(j.conditions).toHaveLength(8);
    expect(j.failed).toEqual(['AA-1', 'AA-8']);
  });

  it('경계: 시험 제외 5개·150줄·시험 300줄은 통과', () => {
    const j = judgeApply(
      base({
        files: [
          ...Array.from({ length: 5 }, (_, i) =>
            f(`${S}/workflows/a${i}.ts`, { added: 30, deleted: 0 }),
          ),
          f(`${S}/a.test.ts`, { status: 'A', added: 300, deleted: 0 }),
        ],
      }),
    );
    expect(j.auto).toBe(true);
    expect(j.size).toEqual({ sourceFiles: 5, sourceLines: 150, testLines: 300 });
  });
});

describe('보호 영역(21 7.2절)', () => {
  it.each([
    [`${S}/http/auth/x.ts`, '인증·권한'],
    [`${S}/http/security/csrf.ts`, '인증·권한'],
    [`${S}/adapters/sandbox/bwrap.ts`, '샌드박스·외부 실행'],
    [`${S}/adapters/ai/claude-adapter.ts`, '샌드박스·외부 실행'],
    [`${S}/adapters/git/index.ts`, '샌드박스·외부 실행'],
    [`${S}/config/secrets/mask.ts`, '비밀값·마스킹·설정'],
    [`${S}/db/schema/ops.ts`, '마이그레이션·DB 스키마'],
    [`${S}/update/request.ts`, '업데이트·감지·등급'],
    [`${S}/selfheal/grade.ts`, '업데이트·감지·등급'],
    [`${S}/main.ts`, '업데이트·감지·등급'],
    ['deploy/updater/run.js', '업데이트·감지·등급'],
    [`${S}/prompts/x.ts`, 'AI 지시'],
    ['package.json', '빌드·실행 설정'],
    ['apps/web/package.json', '빌드·실행 설정'],
    ['package-lock.json', '빌드·실행 설정'],
    ['tsconfig.base.json', '빌드·실행 설정'],
    ['vitest.config.ts', '빌드·실행 설정'],
    ['.github/workflows/ci.yml', '빌드·실행 설정'],
    ['.claude/settings.json', '빌드·실행 설정'],
    ['.mcp.json', '빌드·실행 설정'],
    ['run_plan.bash', '기존 스크립트'],
  ])('%s → %s', (p, area) => {
    expect(protectedAreaOf(p)).toBe(area);
  });

  it.each([
    `${S}/workflows/ticket-core.ts`,
    `${S}/http/routes/dashboard.ts`,
    'apps/web/src/a.tsx',
    'docs/usage.md',
  ])('%s는 보호 영역이 아니다', (p) => {
    expect(protectedAreaOf(p)).toBeNull();
  });

  it('시험 파일·마이그레이션 경로 판별', () => {
    expect(isTestFile(`${S}/a.test.ts`)).toBe(true);
    expect(isTestFile('apps/server/test/int/a.ts')).toBe(true);
    expect(isTestFile(`${S}/a.ts`)).toBe(false);
    expect(isMigrationPath('apps/server/src/db/migrations/0002_x.sql')).toBe(true);
    expect(isMigrationPath(`${S}/db/schema/ops.ts`)).toBe(true);
    expect(isMigrationPath(`${S}/workflows/a.ts`)).toBe(false);
  });
});

describe('git diff --raw --numstat -z 해석', () => {
  it('추가·수정·삭제·이름 변경·바이너리', () => {
    const raw = [
      ':100644 100644 aaa bbb M',
      'a.ts',
      ':000000 100644 000 ccc A',
      'b.test.ts',
      ':100644 000000 ddd 000 D',
      'c.ts',
      ':100644 100644 eee fff R090',
      'old.ts',
      'new.ts',
      ':100644 100644 111 222 M',
      'img.png',
      '3\t1\ta.ts',
      '5\t0\tb.test.ts',
      '0\t4\tc.ts',
      '1\t1\t',
      'old.ts',
      'new.ts',
      '-\t-\timg.png',
      '',
    ].join('\0');
    const files = parseRawNumstat(raw);
    const by = Object.fromEntries(files.map((x) => [x.path, x]));
    expect(by['a.ts']).toMatchObject({ status: 'M', added: 3, deleted: 1 });
    expect(by['b.test.ts']).toMatchObject({ status: 'A', added: 5 });
    expect(by['c.ts']).toMatchObject({ status: 'D', deleted: 4 });
    expect(by['new.ts']).toMatchObject({ status: 'R090', added: 1 });
    expect(by['img.png']).toMatchObject({ binary: true });
  });
});
