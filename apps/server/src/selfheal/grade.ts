import type { Grade, Importance, Priority, Severity } from '@devserver/shared';
import type { IncidentDetector } from './types.js';

// 21 5절: 심각도 S1~S4 × 중요도 I1~I3 → 4등급. 서버 규칙만 쓰며 오류 텍스트를 해석하지 않는다(SEC-38 ④).

export interface SeverityFacts {
  detector: IncidentDetector;
  /** DET-1의 발생 위치 */
  source?: 'api' | 'job' | 'periodic' | 'boot' | undefined;
  /** 작업이 실패로 끝난 내부 예외 */
  jobFailed?: boolean | undefined;
  /** 주기 작업이 예외를 냈으나 다음 주기에 성공 */
  periodicRecovered?: boolean | undefined;
  /** DB 쓰기·무결성 실패 */
  dbFailure?: boolean | undefined;
  /** 스택의 최상위 서버 모듈 또는 API 경로에서 얻은 모듈 이름 */
  module?: string | null | undefined;
}

/** S1에 해당하는 모듈: 인증·샌드박스·비밀값(마스킹·설정 비밀) */
const S1_MODULES = new Set(['auth', 'sandbox', 'secrets']);

const SEVERITY_ORDER: readonly Severity[] = ['S4', 'S3', 'S2', 'S1'];
const sevRank = (s: Severity): number => SEVERITY_ORDER.indexOf(s);

/** 21 5.1절: 여러 조건에 해당하면 가장 높은 값을 쓴다. */
export function severityOf(f: SeverityFacts): Severity {
  const hit: Severity[] = ['S4'];
  if (f.detector === 'DET-3' || f.detector === 'DET-4') hit.push('S1');
  if (f.dbFailure) hit.push('S1');
  if (f.module && S1_MODULES.has(f.module)) hit.push('S1');
  if (f.detector === 'DET-2' || f.detector === 'DET-5') hit.push('S2');
  if (f.detector === 'DET-1' && f.jobFailed) hit.push('S2');
  if (f.detector === 'DET-6') hit.push('S3');
  if (f.detector === 'DET-1') {
    if (f.periodicRecovered) hit.push('S4');
    else hit.push('S3');
  }
  return hit.reduce((a, b) => (sevRank(b) > sevRank(a) ? b : a));
}

/** `maxSeverity(a, b)`: 더 높은 심각도 */
export function higherSeverity(a: Severity, b: Severity): Severity {
  return sevRank(b) > sevRank(a) ? b : a;
}

const I1_MODULES = new Set([
  'auth',
  'db',
  'engine',
  'queue',
  'adapters',
  'approvals',
  'git',
  'merge',
  'deploy',
  'update',
  'selfheal',
  'backup',
  'lifecycle',
  'main',
]);
const I3_MODULES = new Set(['dashboard', 'logs', 'logging', 'cleanup', 'resources', 'client']);
const I2_MODULES = new Set([
  'projects',
  'tickets',
  'comments',
  'spec',
  'notify',
  'templates',
  'prompts',
]);

/** API 경로 템플릿 → 모듈(예: `/api/v1/tickets/:t/approvals/...` → `approvals`) */
export function moduleOfRoute(routeTemplate: string): string | null {
  const parts = routeTemplate
    .split('?')[0]!
    .split('/')
    .filter(
      (p) => p !== '' && p !== 'api' && p !== 'v1' && !p.startsWith(':') && !p.startsWith('{'),
    );
  if (parts.length === 0) return null;
  const alias: Record<string, string> = {
    auth: 'auth',
    login: 'auth',
    approvals: 'approvals',
    decisions: 'approvals',
    dashboard: 'dashboard',
    logs: 'logs',
    diagnostics: 'logs',
    cleanup: 'cleanup',
    projects: 'projects',
    tickets: 'tickets',
    comments: 'comments',
    spec: 'spec',
    notifications: 'notify',
    jobs: 'queue',
    runs: 'engine',
    system: 'selfheal',
    incidents: 'selfheal',
    'self-heal': 'selfheal',
  };
  // `/tickets/:t/approvals`처럼 하위 자원이 더 구체적이면 그것을 우선한다.
  for (let i = parts.length - 1; i >= 0; i--) {
    const m = alias[parts[i]!];
    if (m && (m === 'approvals' || i === 0)) return m;
  }
  return alias[parts[0]!] ?? null;
}

/** 스택 최상위 프레임의 파일(`http/routes/dashboard` 등) → 모듈 이름. 알 수 없으면 null */
export function moduleOfStackFile(file: string | null | undefined): string | null {
  if (!file) return null;
  const parts = file.split('/');
  const [a, b, c] = parts;
  if (a === 'http') {
    if (b === 'auth' || b === 'security') return 'auth';
    if (b === 'routes' && c) return moduleOfRoute(`/${c.replace(/\.(?:ts|js)$/, '')}`);
    return null;
  }
  if (a === 'adapters') return b === 'sandbox' ? 'sandbox' : 'adapters';
  if (a === 'config') return b === 'secrets' ? 'secrets' : null;
  if (a === 'workflows') {
    const base = (b ?? '').toLowerCase();
    if (/dialog|approval/.test(base)) return 'approvals';
    if (/ticket|issue|flow|comment/.test(base)) return 'tickets';
    if (/project|onboarding|import/.test(base)) return 'projects';
    if (/spec/.test(base)) return 'spec';
    return null;
  }
  return a ?? null;
}

/** 21 5.1절 중요도. 판별 불가는 I2다. */
export function importanceOf(module: string | null | undefined): Importance {
  if (!module) return 'I2';
  if (I1_MODULES.has(module)) return 'I1';
  if (I3_MODULES.has(module)) return 'I3';
  if (I2_MODULES.has(module)) return 'I2';
  return 'I2';
}

const MATRIX: Record<Severity, Record<Importance, Grade>> = {
  S1: { I1: 'critical', I2: 'critical', I3: 'high' },
  S2: { I1: 'critical', I2: 'high', I3: 'medium' },
  S3: { I1: 'high', I2: 'medium', I3: 'low' },
  S4: { I1: 'medium', I2: 'low', I3: 'low' },
};

export function gradeOf(severity: Severity, importance: Importance): Grade {
  return MATRIX[severity][importance];
}

export const GRADE_ORDER: readonly Grade[] = ['low', 'medium', 'high', 'critical'];
export const gradeRank = (g: Grade): number => GRADE_ORDER.indexOf(g);

/** 1단계 상향(이미 `critical`이면 그대로) */
export function raiseGrade(g: Grade): Grade {
  return GRADE_ORDER[Math.min(gradeRank(g) + 1, GRADE_ORDER.length - 1)]!;
}

export function higherGrade(a: Grade, b: Grade): Grade {
  return gradeRank(b) > gradeRank(a) ? b : a;
}

/** 같은 지문이 1시간에 10회 이상이면 1단계 올린다(21 5.1절). */
export const REPEAT_RAISE_COUNT = 10;
export function gradeAfterRepeats(base: Grade, countInHour: number): Grade {
  return countInHour >= REPEAT_RAISE_COUNT ? raiseGrade(base) : base;
}

export interface AiRaiseResult {
  severity: Severity;
  grade: Grade;
  changed: boolean;
}

/**
 * `analyze` run의 `severityRaise`는 올리기만 한다(낮추거나 같은 값은 무시). 중요도는 서버가 정한 값을 쓴다.
 * 등급이 현재보다 높아질 때만 `changed`다.
 */
export function applySeverityRaise(
  cur: { severity: Severity; importance: Importance; grade: Grade },
  raise: Severity | null | undefined,
): AiRaiseResult {
  if (!raise || sevRank(raise) <= sevRank(cur.severity)) {
    return { severity: cur.severity, grade: cur.grade, changed: false };
  }
  const grade = higherGrade(cur.grade, gradeOf(raise, cur.importance));
  return { severity: raise, grade, changed: gradeRank(grade) > gradeRank(cur.grade) };
}

/** 21 5.3절: 등급 → 티켓 우선순위 */
export function priorityOfGrade(g: Grade): Priority {
  return g === 'critical' ? 'urgent' : g;
}

export function gradeLabel(g: Grade): string {
  return { critical: '긴급', high: '높음', medium: '보통', low: '낮음' }[g];
}
