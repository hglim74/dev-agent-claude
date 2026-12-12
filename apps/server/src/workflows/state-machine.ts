// 05 FR-WF-1: 티켓 상태는 이 전이 함수 1곳에서만 바뀐다. 표에 없는 조합은 거부한다.
// 순수 함수다: (현재 상태, 사건, 맥락) → 다음 상태 + 부수 작업. DB·시계·프로세스를 건드리지 않는다.

import {
  CURRENT_MILESTONE,
  isTerminalStatus,
  isTicketTypeSupported,
  type Milestone,
  type Origin,
  type TicketStatus,
  type TicketType,
} from '@devserver/shared';
import type { WorkflowEvent } from './events.js';
import type { TicketState, TransitionResult, WorkflowContext } from './types.js';
import { handleCommon } from './transitions/common.js';
import { handleEnhancement } from './transitions/enhancement.js';
import { handleIssue } from './transitions/issue.js';
import { handleNewDev } from './transitions/new-dev.js';
import { handleRelease } from './transitions/release.js';
import { handleSetup } from './transitions/setup.js';
import { handleSubtask } from './transitions/subtask.js';
import { notAllowed, type Handler } from './transitions/util.js';

const BY_TYPE: Record<TicketType, Handler> = {
  new_dev: handleNewDev,
  issue: handleIssue,
  enhancement: handleEnhancement,
  release: handleRelease,
  subtask: handleSubtask,
  setup: handleSetup,
};

const DEV_STATUSES: readonly TicketStatus[] = [
  'open',
  'spec_writing',
  'spec_review',
  'spec_approval',
  'planning',
  'implementing',
  'merging',
  'done',
  'canceled',
];

/** 05 2.2절 "사용 유형" 열: 유형별로 가질 수 있는 상태. 그 밖의 조합은 존재할 수 없다. */
export const VALID_STATUSES: Record<TicketType, readonly TicketStatus[]> = {
  new_dev: [...DEV_STATUSES, 'documenting'],
  issue: [...DEV_STATUSES, 'analyzing'],
  enhancement: [...DEV_STATUSES, 'analyzing', 'documenting'],
  release: [
    'open',
    'versioning',
    'building',
    'testing',
    'release_approval',
    'merging',
    'deploying',
    'manual_step',
    'done',
    'canceled',
  ],
  subtask: ['open', 'implementing', 'done', 'canceled'],
  setup: ['open', 'done', 'canceled'],
};

/** 유형별 전이표를 먼저 보고, 해당 사건이 없으면 공통 전이(05 3절)를 본다. */
export function transition(
  state: TicketState,
  event: WorkflowEvent,
  ctx: WorkflowContext = {},
): TransitionResult {
  if (isTerminalStatus(state.status)) {
    return {
      ok: false,
      code: 'terminal',
      message: '완료·취소된 티켓은 다시 열 수 없다. 새 티켓을 만들고 연관으로 연결한다',
    };
  }
  if (!VALID_STATUSES[state.type].includes(state.status)) {
    return {
      ok: false,
      code: 'not_allowed',
      message: `${state.type} 티켓에는 ${state.status} 상태가 없다(05 2.2절)`,
    };
  }
  return (
    BY_TYPE[state.type](state, event, ctx) ??
    handleCommon(state, event, ctx) ??
    notAllowed(state, event)
  );
}

export type CreationCheck = { ok: true } | { ok: false; code: 'unsupported'; message: string };

/** 유형별로 만들 수 있는 출처(04 2.1절): 요청 티켓은 관리자(이슈는 서버의 자가 장애 포함), 하위는 계획, 설정은 서버. */
const ALLOWED_ORIGINS: Record<TicketType, readonly Origin[]> = {
  new_dev: ['admin'],
  issue: ['admin', 'system'],
  enhancement: ['admin'],
  release: ['admin'],
  subtask: ['plan'],
  setup: ['system'],
};

/** 티켓 생성 가능 여부. 마일스톤 미지원 유형은 거부한다(17 8절). */
export function checkTicketCreation(
  input: { type: TicketType; origin: Origin },
  milestone: Milestone = CURRENT_MILESTONE,
): CreationCheck {
  if (!ALLOWED_ORIGINS[input.type].includes(input.origin)) {
    return {
      ok: false,
      code: 'unsupported',
      message: `${input.origin}은(는) ${input.type} 티켓을 만들 수 없다`,
    };
  }
  if (!isTicketTypeSupported(input.type, milestone)) {
    return {
      ok: false,
      code: 'unsupported',
      message: `${input.type} 유형은 ${milestone}에서 아직 지원하지 않는다`,
    };
  }
  return { ok: true };
}

/** 칸반 드래그(취소 열로 이동)의 전이. 승인·반려·재개는 전용 버튼으로만 한다(05 2.3절). */
export function kanbanCancel(state: TicketState, ctx: WorkflowContext = {}): TransitionResult {
  return transition(state, { type: 'cancel' }, ctx);
}
