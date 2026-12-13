// 04 2.1절·17 8절: 티켓 유형·마일스톤별 지원 여부.

export const TICKET_TYPES = [
  'new_dev',
  'issue',
  'enhancement',
  'release',
  'subtask',
  'setup',
] as const;
export type TicketType = (typeof TICKET_TYPES)[number];

/** 요청 티켓: 관리자가 만드는 4개 유형. AI는 만들 수 없다. */
export const REQUEST_TICKET_TYPES = [
  'new_dev',
  'issue',
  'enhancement',
  'release',
] as const satisfies readonly TicketType[];
export type RequestTicketType = (typeof REQUEST_TICKET_TYPES)[number];

export const TICKET_TYPE_LABELS: Record<TicketType, string> = {
  new_dev: '신규 개발',
  issue: '이슈',
  enhancement: '추가 개발',
  release: '릴리즈',
  subtask: '하위 작업',
  setup: '설정',
};

export const MILESTONES = ['M0', 'M1', 'M2', 'M3', 'M4'] as const;
export type Milestone = (typeof MILESTONES)[number];

/** 유형을 처음 지원하는 마일스톤(17 8절). 그 전에는 생성을 거부한다. */
export const TICKET_TYPE_SUPPORTED_SINCE: Record<TicketType, Milestone> = {
  setup: 'M1',
  issue: 'M1',
  new_dev: 'M2',
  subtask: 'M2',
  enhancement: 'M3',
  release: 'M4',
};

export function isTicketTypeSupported(type: TicketType, milestone: Milestone): boolean {
  return MILESTONES.indexOf(TICKET_TYPE_SUPPORTED_SINCE[type]) <= MILESTONES.indexOf(milestone);
}

/** 이 서버 빌드가 지원하는 마일스톤. 구현이 진행되며 올린다. */
export const CURRENT_MILESTONE: Milestone = 'M2';

export const SPEC_VERDICTS = ['change_needed', 'no_change', 'no_action'] as const;
export type SpecVerdict = (typeof SPEC_VERDICTS)[number];

export const TICKET_LIMITS = {
  titleMax: 120,
  subtaskTitleMax: 80,
  descriptionMax: 50_000,
  labelsMax: 10,
  labelMax: 30,
  dependsOnMax: 20,
  commentMax: 20_000,
} as const;

/** 티켓키 접두어(04 2.3절). */
export const TICKET_PREFIX_PATTERN = /^[A-Z][A-Z0-9]{1,9}$/;
