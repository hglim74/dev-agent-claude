// 05 3절 공통 전이(T-C-01~12)와 10.2·10.3절 취소·일시정지·재개. 유형별 전이표가 다루지 않는 사건을 처리한다.

import type { TicketStatus } from '@devserver/shared';
import { isApprovalStatus } from '@devserver/shared';
import { effect, type WorkflowEvent } from '../events.js';
import type { TicketState, TransitionOk, TransitionRejected, WorkflowContext } from '../types.js';
import { at, guardFailed, notAllowed, ok, REQUEST_DEV_TYPES } from './util.js';

/** "AI run이 있는 상태"(T-C-01~04). `open`은 설정 티켓의 `claude_init`만 해당한다. */
const AI_STATUSES: readonly TicketStatus[] = [
  'analyzing',
  'spec_writing',
  'spec_review',
  'planning',
  'implementing',
  'documenting',
];

/** T-C-11: `claude` run 또는 build·test·setup·verify가 실행될 수 있는 상태. merging·versioning·deploying은 제외(3.3절). */
const RESOURCE_PAUSABLE: readonly TicketStatus[] = [...AI_STATUSES, 'building', 'testing'];

function hasAiRun(state: TicketState): boolean {
  return AI_STATUSES.includes(state.status) || (state.type === 'setup' && state.status === 'open');
}

function canPauseForResource(state: TicketState): boolean {
  return (
    RESOURCE_PAUSABLE.includes(state.status) || (state.type === 'setup' && state.status === 'open')
  );
}

/** 10.2절 취소 가능 조건. 불가면 거부 결과를 돌려준다. */
export function cancelBlocked(state: TicketState, ctx: WorkflowContext): TransitionRejected | null {
  if (state.status === 'merging' && (ctx.mergeApplied || state.holdReason === 'push_failed')) {
    return guardFailed('merge_applied', '기본 브랜치에 머지가 반영된 뒤에는 취소할 수 없다');
  }
  if (state.status === 'deploying') {
    if (ctx.uploadRunning) {
      return guardFailed('upload_running', '업로드가 실행 중이면 결과가 나온 뒤에 판단한다');
    }
    if (state.waitingFor !== 'action' || !ctx.remoteNotReflected) {
      return guardFailed('remote_reflected', '원격 미반영이 확인된 경우에만 배포를 취소할 수 있다');
    }
  }
  return null;
}

/** 10.2절 취소 처리. `ruleId`는 유형별로 다르다(T-C-10, T-SUB-03). */
export function cancelTicket(
  state: TicketState,
  event: Extract<WorkflowEvent, { type: 'cancel' }>,
  ctx: WorkflowContext,
  ruleId: string,
): TransitionOk | TransitionRejected {
  const blocked = cancelBlocked(state, ctx);
  if (blocked) return blocked;
  const resolution = event.resolution ?? 'canceled';
  const bySystem = resolution !== 'canceled';
  if (bySystem && state.type !== 'subtask') {
    return guardFailed('resolution', 'replanned·parent_canceled는 하위 티켓에만 쓴다');
  }
  return ok(
    state,
    ruleId,
    bySystem ? 'system' : 'human',
    { status: 'canceled', waitingFor: 'none', resolution },
    [
      effect('stop_processes'),
      effect('remove_jobs'),
      effect('expire_questions'),
      effect('expire_approval'),
      effect('cancel_children', { resolution: 'parent_canceled' }),
      effect('preserve_branch'),
    ],
  );
}

/** 재개 시 되돌릴 대기(10.3절). */
function resumeTarget(state: TicketState, ctx: WorkflowContext) {
  if (isApprovalStatus(state.status)) return { waitingFor: 'approval' as const };
  if (state.status === 'manual_step') {
    return { waitingFor: 'action' as const, holdReason: 'manual_step' as const };
  }
  if (ctx.pendingQuestion) return { waitingFor: 'answer' as const };
  return { waitingFor: 'none' as const };
}

const RETRY_HOLDS = ['failed', 'interrupted', 'limit_exhausted', 'push_failed'] as const;

export function handleCommon(
  state: TicketState,
  event: WorkflowEvent,
  ctx: WorkflowContext,
): TransitionOk | TransitionRejected | null {
  const running = state.waitingFor === 'none';
  switch (event.type) {
    case 'question':
      if (!running || !hasAiRun(state)) return notAllowed(state, event);
      return event.mode === 'ask'
        ? ok(state, 'T-C-01', 'ai', { waitingFor: 'answer' }, [
            effect('create_decision', { mode: 'ask' }),
            effect('notify', { event: 'question' }),
          ])
        : ok(state, 'T-C-02', 'ai', { waitingFor: 'action', holdReason: 'question_paused' }, [
            effect('create_decision', { mode: 'pause' }),
            effect('notify', { event: 'question' }),
          ]);
    case 'answered':
      if (!at(state, [state.status], 'answer')) return notAllowed(state, event);
      return ok(state, 'T-C-01', 'human', { waitingFor: 'none' }, [effect('enqueue')]);
    case 'limit_reached':
      if (!running || !hasAiRun(state)) return notAllowed(state, event);
      return event.exhausted
        ? ok(state, 'T-C-04', 'system', { waitingFor: 'action', holdReason: 'limit_exhausted' }, [
            effect('notify', { event: 'action_required' }),
          ])
        : ok(state, 'T-C-03', 'system', { waitingFor: 'limit' }, [
            effect('schedule_limit_resume'),
            effect('notify', { event: 'limit_started' }),
          ]);
    case 'limit_resumed':
      if (state.waitingFor !== 'limit') return notAllowed(state, event);
      return ok(state, 'T-C-03', 'system', { waitingFor: 'none' }, [
        effect('enqueue'),
        effect('notify', { event: 'limit_resumed' }),
      ]);
    case 'run_failed':
      if (!running) return notAllowed(state, event);
      return event.retriesLeft
        ? ok(state, 'T-C-05', 'system', {}, [effect('auto_retry')])
        : ok(state, 'T-C-06', 'system', { waitingFor: 'action', holdReason: 'failed' }, [
            effect('comment', { commentKind: 'error', code: 'failed' }),
            effect('notify', { event: 'action_required' }),
          ]);
    case 'server_interrupted':
      if (!running) return notAllowed(state, event);
      return event.consecutive >= 3
        ? ok(state, 'T-C-07', 'system', { waitingFor: 'action', holdReason: 'interrupted' }, [
            effect('notify', { event: 'action_required' }),
          ])
        : ok(state, 'T-C-07', 'system', {}, [effect('enqueue')]);
    case 'step_limit':
      if (
        !running ||
        !(REQUEST_DEV_TYPES as readonly string[]).includes(state.type) ||
        !['spec_writing', 'implementing'].includes(state.status)
      ) {
        return notAllowed(state, event);
      }
      return ok(state, 'T-C-08', 'system', { waitingFor: 'action', holdReason: 'step_limit' }, [
        effect('notify', { event: 'action_required' }),
      ]);
    case 'continue_steps':
      if (!at(state, [state.status], 'action', 'step_limit')) return notAllowed(state, event);
      return ok(state, 'T-C-08', 'human', { waitingFor: 'none' }, [
        effect('reset_step_count'),
        effect('enqueue'),
      ]);
    case 'pause': {
      // 사람의 조치를 기다리는 중(action)에는 이미 배정이 멈춰 있다. 단 `manual_step`은 버튼 비활성화를 위해 허용(10.3절).
      const pausable = state.waitingFor !== 'action' || state.holdReason === 'manual_step';
      if (!pausable)
        return guardFailed('already_waiting_action', '이미 사람의 조치를 기다리는 중이다');
      return ok(state, 'T-C-09', 'human', { waitingFor: 'action', holdReason: 'paused' }, [
        effect('stop_processes'),
      ]);
    }
    case 'resume': {
      if (state.waitingFor !== 'action') return notAllowed(state, event);
      if (state.holdReason === 'question_paused') {
        if (!ctx.answerSaved)
          return guardFailed('answer_not_saved', '답변을 먼저 저장해야 재개할 수 있다');
        return ok(state, 'W-RESUME', 'human', { waitingFor: 'none' }, [effect('enqueue')]);
      }
      if (state.holdReason !== 'paused') return notAllowed(state, event);
      const target = resumeTarget(state, ctx);
      return ok(
        state,
        'W-RESUME',
        'human',
        target,
        target.waitingFor === 'none' ? [effect('enqueue')] : [],
      );
    }
    case 'retry': {
      const hold = state.holdReason;
      if (
        state.waitingFor !== 'action' ||
        !hold ||
        !(RETRY_HOLDS as readonly string[]).includes(hold)
      ) {
        return notAllowed(state, event);
      }
      return ok(state, 'W-RETRY', 'human', { waitingFor: 'none' }, [
        effect('reset_retry_count'),
        ...(hold === 'limit_exhausted' ? [effect('reset_limit_wait_count')] : []),
        effect(hold === 'push_failed' ? 'retry_push' : 'enqueue'),
      ]);
    }
    case 'cancel':
      return cancelTicket(state, event, ctx, 'T-C-10');
    case 'resource_pause':
      if (!running || !canPauseForResource(state)) return notAllowed(state, event);
      return ok(state, 'T-C-11', 'system', { waitingFor: 'resource' }, [
        effect('notify', { event: 'resource_paused' }),
      ]);
    case 'resource_resume':
      if (state.waitingFor !== 'resource') return notAllowed(state, event);
      return ok(state, 'T-C-12', 'system', { waitingFor: 'none' }, [
        effect('enqueue'),
        effect('notify', { event: 'resource_resumed' }),
      ]);
    case 'dependency_canceled':
      if (!at(state, ['open'])) return notAllowed(state, event);
      return ok(
        state,
        'W-DEP-CANCELED',
        'system',
        { waitingFor: 'action', holdReason: 'dependency_canceled' },
        [effect('notify', { event: 'action_required' })],
      );
    case 'release_dependency':
      if (!at(state, ['open'], 'action', 'dependency_canceled')) return notAllowed(state, event);
      return ok(state, 'W-DEP-RELEASE', 'human', { waitingFor: 'none' }, [effect('enqueue')]);
    case 'push_failed':
      if (!at(state, ['merging']) || state.type === 'subtask') return notAllowed(state, event);
      return ok(
        state,
        'W-PUSH-FAILED',
        'system',
        { waitingFor: 'action', holdReason: 'push_failed' },
        [
          effect('comment', { commentKind: 'error', code: 'push_failed' }),
          effect('notify', { event: 'action_required' }),
        ],
      );
    case 'push_skip_complete':
      if (!at(state, ['merging'], 'action', 'push_failed')) return notAllowed(state, event);
      return ok(
        state,
        'W-PUSH-SKIP',
        'human',
        { status: 'done', waitingFor: 'none', resolution: 'completed' },
        [effect('notify', { event: 'ticket_done' })],
      );
    default:
      return null;
  }
}
