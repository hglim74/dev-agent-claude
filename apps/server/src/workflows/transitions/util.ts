// 전이 결과를 만드는 공통 도우미.

import type {
  TicketStatus,
  TicketType,
  WaitingFor,
  HoldReason,
  Resolution,
} from '@devserver/shared';
import type { Actor, Effect, WorkflowEvent } from '../events.js';
import type { TicketState, TransitionOk, TransitionRejected, WorkflowContext } from '../types.js';

export type Handler = (
  state: TicketState,
  event: WorkflowEvent,
  ctx: WorkflowContext,
) => TransitionOk | TransitionRejected | null;

export interface NextPatch {
  status?: TicketStatus;
  waitingFor?: WaitingFor;
  holdReason?: HoldReason | null;
  resolution?: Resolution | null;
}

/** 패치를 적용한 다음 상태. `waitingFor`를 바꾸면서 `holdReason`을 안 주면 비운다. */
export function applyPatch(state: TicketState, patch: NextPatch): TicketState {
  const waitingFor = patch.waitingFor ?? state.waitingFor;
  const holdReason =
    patch.holdReason !== undefined
      ? patch.holdReason
      : patch.waitingFor !== undefined || patch.status !== undefined
        ? null
        : state.holdReason;
  return {
    type: state.type,
    status: patch.status ?? state.status,
    waitingFor,
    holdReason: waitingFor === 'action' ? holdReason : null,
    resolution: patch.resolution !== undefined ? patch.resolution : state.resolution,
  };
}

export function ok(
  state: TicketState,
  ruleId: string,
  actor: Actor,
  patch: NextPatch,
  effects: Effect[] = [],
): TransitionOk {
  const next = applyPatch(state, patch);
  return {
    ok: true,
    ruleId,
    actor,
    from: state,
    next,
    statusChanged: next.status !== state.status,
    effects,
  };
}

export function notAllowed(state: TicketState, event: WorkflowEvent): TransitionRejected {
  return {
    ok: false,
    code: 'not_allowed',
    message: `허용되지 않는 전이: ${state.type}/${state.status}/${state.waitingFor}에서 ${event.type}`,
  };
}

export function guardFailed(guard: string, message: string): TransitionRejected {
  return { ok: false, code: 'guard', guard, message };
}

/** 지금 상태가 (상태 목록, 대기, 보류 사유)와 맞는가. */
export function at(
  state: TicketState,
  statuses: readonly TicketStatus[],
  waitingFor: WaitingFor = 'none',
  holdReason?: HoldReason,
): boolean {
  return (
    statuses.includes(state.status) &&
    state.waitingFor === waitingFor &&
    (holdReason === undefined || state.holdReason === holdReason)
  );
}

export const REQUEST_DEV_TYPES = [
  'new_dev',
  'issue',
  'enhancement',
] as const satisfies readonly TicketType[];
