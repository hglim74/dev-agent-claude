import {
  DEFAULT_PERSONA,
  PERSONAS,
  isSubtaskPersona,
  type AiJobKind,
  type Persona,
} from '@devserver/shared';

// 18 4절: 작업 유형·상태 → 페르소나 배정, 5절: 검토 run 세션 분리.

/** 구조 문서(`architecture.md`로 끝나거나 `spec/design/` 아래) 판정. AI에게 묻지 않는다(18 4.1절). */
export function isStructuralSpecDoc(docPath: string): boolean {
  const p = docPath.replace(/\\/g, '/').replace(/^\.\//, '');
  return p.endsWith('architecture.md') || p.startsWith('spec/design/') || p.startsWith('design/');
}

/**
 * `Record<AiJobKind, …>`이므로 새 작업 종류를 추가하고 여기에 행을 넣지 않으면 타입 검사가 실패한다(18 4.1절).
 * 함수 값은 입력(문서 경로·하위 티켓 역할)에 따라 달라지는 행이다.
 */
const BASE_PERSONA: Record<AiJobKind, Persona | ((i: PersonaAssignInput) => Persona)> = {
  claude_init: 'tech_writer',
  import_claude_md: 'tech_writer',
  analyze: 'requirements_analyst',
  spec_plan: 'spec_writer',
  spec_doc: (i) => (i.docPath && isStructuralSpecDoc(i.docPath) ? 'architect' : 'spec_writer'),
  spec_cross_check: 'reviewer_tester',
  spec_optimize: 'tech_writer',
  impl_plan: 'architect',
  implement: (i) => normalizeRole(i.ticketPersona),
  guide: 'tech_writer',
  failure_analysis: 'release_engineer',
};

export interface PersonaAssignInput {
  /** `spec_doc`의 대상 파일 경로(프로젝트 루트 기준). */
  docPath?: string | null;
  /** `implement`: 하위 티켓에 저장된 역할. 없거나 틀리면 `impl_general`. */
  ticketPersona?: string | null;
}

/** 틀린·없는 하위 티켓 역할은 `impl_general`(18 4.3절). */
export function normalizeRole(value: unknown): Persona {
  return isSubtaskPersona(value) ? value : DEFAULT_PERSONA;
}

/** 작업 등록 시점에 `jobs.persona`로 저장할 값(FR-AGT-2). 항상 12개 중 하나이며 빈 값은 없다. */
export function assignPersona(kind: AiJobKind, input: PersonaAssignInput = {}): Persona {
  const rule = BASE_PERSONA[kind];
  return typeof rule === 'function' ? rule(input) : rule;
}

export function isAiJobKind(kind: string): kind is AiJobKind {
  return Object.prototype.hasOwnProperty.call(BASE_PERSONA, kind);
}

/** 역할 이름이 든 시작 코멘트(18 9절). */
export function startComment(persona: Persona, attempt: number, max: number): string {
  return `${PERSONAS[persona].label}가 작업을 시작합니다. (시도 ${attempt}/${max})`;
}

/** 역할 미지정 보고 코멘트(18 4.3절). 0건이면 null. */
export function unassignedRoleComment(count: number): string | null {
  return count > 0 ? `역할 미지정 항목 ${count}개를 구현(공통)으로 배정` : null;
}

/** 관리자 역할 변경 system 코멘트(18 4.4절). */
export function roleChangeComment(from: Persona | null, to: Persona): string {
  return `역할 변경: ${from ? PERSONAS[from].label : '-'} → ${PERSONAS[to].label} (관리자)`;
}

/** 작성 run의 대화를 넘기지 않고 새 세션을 써야 하는 검토 작업(18 5절). */
const REVIEW_KINDS: ReadonlySet<AiJobKind> = new Set(['spec_cross_check', 'spec_optimize']);

export function isReviewKind(kind: AiJobKind): boolean {
  return REVIEW_KINDS.has(kind);
}

export interface SessionCandidate {
  id: string;
  persona: Persona;
  /** 이 세션을 만든 작업. */
  jobId: string | null;
  resumable: boolean;
}

export type SessionDecision =
  | { mode: 'resume'; sessionId: string }
  | { mode: 'new'; reason: 'none' | 'role_changed' | 'review_separation' | 'not_resumable' };

/**
 * 이어하기 세션 선택(18 4.4·5절).
 * - 검토 작업: 같은 작업의 세션만 재사용(재시도·한도·답변 후 이어하기). 다른 작업의 세션은 절대 쓰지 않는다.
 * - 그 밖: 같은 역할의 이어하기 가능한 세션. 역할이 바뀌면 새 세션(재시도 횟수는 쓰지 않음).
 * `candidates`는 최신순.
 */
export function chooseSession(input: {
  kind: AiJobKind;
  jobId: string;
  persona: Persona;
  candidates: readonly SessionCandidate[];
}): SessionDecision {
  const { kind, jobId, persona, candidates } = input;
  if (isReviewKind(kind)) {
    const own = candidates.find((c) => c.jobId === jobId && c.persona === persona);
    if (own)
      return own.resumable
        ? { mode: 'resume', sessionId: own.id }
        : { mode: 'new', reason: 'not_resumable' };
    return { mode: 'new', reason: candidates.length > 0 ? 'review_separation' : 'none' };
  }
  const same = candidates.find((c) => c.persona === persona);
  if (same)
    return same.resumable
      ? { mode: 'resume', sessionId: same.id }
      : { mode: 'new', reason: 'not_resumable' };
  return { mode: 'new', reason: candidates.length > 0 ? 'role_changed' : 'none' };
}
