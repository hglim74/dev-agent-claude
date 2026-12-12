// 18 2절: 페르소나 12개의 식별자·표시 이름·분류·하위 티켓 지정 가능 여부.

export const PERSONA_IDS = [
  'requirements_analyst',
  'spec_writer',
  'architect',
  'impl_backend',
  'impl_frontend',
  'impl_database',
  'impl_system',
  'impl_network',
  'impl_general',
  'reviewer_tester',
  'tech_writer',
  'release_engineer',
] as const;
export type Persona = (typeof PERSONA_IDS)[number];

export interface PersonaDef {
  id: Persona;
  label: string;
  category: '분석' | '사양' | '설계' | '구현' | '검토' | '문서' | '릴리즈';
  /** 하위 티켓의 `persona`로 지정할 수 있는가. */
  assignableToSubtask: boolean;
}

export const PERSONAS: Record<Persona, PersonaDef> = {
  requirements_analyst: {
    id: 'requirements_analyst',
    label: '요구분석',
    category: '분석',
    assignableToSubtask: false,
  },
  spec_writer: {
    id: 'spec_writer',
    label: '사양정의',
    category: '사양',
    assignableToSubtask: false,
  },
  architect: {
    id: 'architect',
    label: '설계(아키텍트)',
    category: '설계',
    assignableToSubtask: false,
  },
  impl_backend: {
    id: 'impl_backend',
    label: '구현 BE',
    category: '구현',
    assignableToSubtask: true,
  },
  impl_frontend: {
    id: 'impl_frontend',
    label: '구현 FE',
    category: '구현',
    assignableToSubtask: true,
  },
  impl_database: {
    id: 'impl_database',
    label: '구현 DB',
    category: '구현',
    assignableToSubtask: true,
  },
  impl_system: {
    id: 'impl_system',
    label: '구현 System',
    category: '구현',
    assignableToSubtask: true,
  },
  impl_network: {
    id: 'impl_network',
    label: '구현 Network',
    category: '구현',
    assignableToSubtask: true,
  },
  impl_general: {
    id: 'impl_general',
    label: '구현(공통)',
    category: '구현',
    assignableToSubtask: true,
  },
  reviewer_tester: {
    id: 'reviewer_tester',
    label: '검토·시험',
    category: '검토',
    assignableToSubtask: true,
  },
  tech_writer: {
    id: 'tech_writer',
    label: '문서 작성',
    category: '문서',
    assignableToSubtask: true,
  },
  release_engineer: {
    id: 'release_engineer',
    label: '릴리즈',
    category: '릴리즈',
    assignableToSubtask: false,
  },
};

/** 하위 티켓에 지정할 수 있는 8개(18 4.2절). */
export const SUBTASK_PERSONAS = PERSONA_IDS.filter(
  (id) => PERSONAS[id].assignableToSubtask,
) as readonly Persona[];

/** 기본 역할(18 4.3절): 판단할 수 없거나 값이 틀리면 이 값. */
export const DEFAULT_PERSONA: Persona = 'impl_general';

export function isPersona(value: unknown): value is Persona {
  return typeof value === 'string' && (PERSONA_IDS as readonly string[]).includes(value);
}

export function isSubtaskPersona(value: unknown): value is Persona {
  return isPersona(value) && PERSONAS[value].assignableToSubtask;
}

/** 틀린·없는 역할은 계획 실패 없이 `impl_general`(18 4.3절·08 6.4절). */
export function normalizeSubtaskPersona(value: unknown): Persona {
  return isSubtaskPersona(value) ? value : DEFAULT_PERSONA;
}

export function personaLabel(id: Persona): string {
  return PERSONAS[id].label;
}
