// 05 4·5·6절: `new_dev`·`issue`·`enhancement`가 공유하는 spec→계획→구현→머지 흐름.
// 유형별 파일(new-dev.ts 등)은 전이 ID와 분기 설정만 넘기고, 전이 규칙 자체는 여기 한 곳에 둔다.

import { MILESTONES, CURRENT_MILESTONE, type Milestone } from '@devserver/shared';
import { effect, type WorkflowEvent } from '../events.js';
import type { TicketState, TransitionOk, TransitionRejected, WorkflowContext } from '../types.js';
import { at, guardFailed, notAllowed, ok } from './util.js';

export type RuleKey =
  | 'assign'
  | 'analysisChange'
  | 'analysisNoChange'
  | 'noChangeComplete'
  | 'specWritten'
  | 'reviewApproval'
  | 'reviewSkip'
  | 'specApprove'
  | 'specReject'
  | 'planReady'
  | 'childrenDone'
  | 'replan'
  | 'specChanged'
  | 'rewrite'
  | 'guideDone'
  | 'mergeFix'
  | 'mergeDone'
  | 'approveReturn';

export interface DevFlowSpec {
  /** 전이표 ID. 해당 전이가 없는 유형은 키를 두지 않는다. */
  ids: Partial<Record<RuleKey, string>>;
  /** 분석(`analyzing`) 단계가 있는가(`issue`·`enhancement`). */
  analysis: boolean;
  /** `implementing` 뒤에 가이드 작성(`documenting`)이 있는가. */
  documenting: boolean;
  /** 9.1절: spec 승인을 설정으로 생략할 수 없는가(`new_dev`). */
  mandatoryApproval: boolean;
  /** 분석 결과 `change_needed`(spec 수정 흐름)를 지원하는 최소 마일스톤. 없으면 제한 없음. */
  specChangeSince: Milestone | null;
  /** 가이드 판정: `new_dev`는 본문 있는 문서가 필수, `enhancement`는 "갱신 불필요" 사유로도 통과. */
  guideAllowsNotNeeded: boolean;
}

const PLAN_PHASES = ['planning', 'implementing', 'documenting'] as const;
const PLAN_PHASES_NO_GUIDE = ['planning', 'implementing'] as const;

function id(spec: DevFlowSpec, key: RuleKey): string {
  const v = spec.ids[key];
  if (!v) throw new Error(`전이 ID 누락: ${key}`);
  return v;
}

/** 9.4절: 요청 변경이 걸리는 단계. 가이드 단계가 없는 유형은 documenting이 빠진다. */
function phasesOf(spec: DevFlowSpec) {
  return spec.documenting ? PLAN_PHASES : PLAN_PHASES_NO_GUIDE;
}

function milestoneBefore(a: Milestone, b: Milestone): boolean {
  return MILESTONES.indexOf(a) < MILESTONES.indexOf(b);
}

export function handleDevFlow(
  spec: DevFlowSpec,
  state: TicketState,
  event: WorkflowEvent,
  ctx: WorkflowContext,
): TransitionOk | TransitionRejected | null {
  switch (event.type) {
    case 'assign': {
      if (!at(state, ['open'])) return notAllowed(state, event);
      if (!ctx.dependenciesDone)
        return guardFailed('dependencies_not_done', '선행 티켓이 모두 완료되지 않았다');
      return ok(state, id(spec, 'assign'), 'system', {
        status: spec.analysis ? 'analyzing' : 'spec_writing',
      });
    }
    case 'analysis_result': {
      if (!spec.analysis || !at(state, ['analyzing'])) return notAllowed(state, event);
      if (event.verdict === 'change_needed') {
        const since = spec.specChangeSince;
        if (since && milestoneBefore(ctx.milestone ?? CURRENT_MILESTONE, since)) {
          // 05 3.1절 아래·17 8절: spec 수정 흐름이 아직 없으면 사람에게 넘기고 안내한다.
          return ok(
            state,
            id(spec, 'analysisChange'),
            'ai',
            { waitingFor: 'action', holdReason: 'failed' },
            [
              effect('comment', { commentKind: 'system', code: 'spec_change_unsupported' }),
              effect('notify', { event: 'action_required' }),
            ],
          );
        }
        return ok(state, id(spec, 'analysisChange'), 'ai', { status: 'spec_writing' });
      }
      if (event.verdict === 'no_change') {
        return ok(state, id(spec, 'analysisNoChange'), 'ai', { status: 'planning' });
      }
      return ok(
        state,
        id(spec, 'noChangeComplete'),
        'ai',
        { waitingFor: 'action', holdReason: 'no_change_needed' },
        [effect('notify', { event: 'action_required' })],
      );
    }
    case 'confirm_no_change':
      if (!spec.analysis || !at(state, ['analyzing'], 'action', 'no_change_needed')) {
        return notAllowed(state, event);
      }
      return ok(
        state,
        id(spec, 'noChangeComplete'),
        'human',
        { status: 'done', waitingFor: 'none', resolution: 'no_change' },
        [effect('notify', { event: 'ticket_done' })],
      );
    case 'reanalyze':
      if (!spec.analysis || !at(state, ['analyzing'], 'action', 'no_change_needed')) {
        return notAllowed(state, event);
      }
      return ok(state, 'W-REANALYZE', 'human', { waitingFor: 'none' }, [
        effect('rerun', event.note ? { note: event.note } : undefined),
        effect('enqueue'),
      ]);
    case 'spec_written':
      if (!at(state, ['spec_writing'])) return notAllowed(state, event);
      return ok(state, id(spec, 'specWritten'), 'ai', { status: 'spec_review' });
    case 'review_done': {
      if (!at(state, ['spec_review'])) return notAllowed(state, event);
      const actor = event.reviewsSkipped ? 'system' : 'ai';
      if (spec.mandatoryApproval && !event.approvalRequired) {
        return guardFailed('approval_mandatory', 'new_dev의 spec 승인은 생략할 수 없다(APR-1)');
      }
      if (event.approvalRequired) {
        return ok(
          state,
          id(spec, 'reviewApproval'),
          actor,
          { status: 'spec_approval', waitingFor: 'approval' },
          [
            effect('create_approval', { approvalKind: 'spec' }),
            effect('notify', { event: 'approval_request' }),
          ],
        );
      }
      return ok(state, id(spec, 'reviewSkip'), actor, { status: 'planning' }, [
        effect('comment', { commentKind: 'system', code: 'approval_skipped' }),
      ]);
    }
    case 'spec_approve': {
      if (!at(state, ['spec_approval'], 'approval')) return notAllowed(state, event);
      if (!ctx.approvalTargetMatches) {
        return guardFailed('approval_target_changed', '승인 요청의 commit이 현재 spec과 다르다');
      }
      const back = ctx.approvalReturnStatus;
      if (back) {
        if (back === 'documenting' && !spec.documenting) {
          return guardFailed('no_documenting', '이 유형에는 가이드 작성 단계가 없다');
        }
        return ok(state, id(spec, 'approveReturn'), 'human', { status: back, waitingFor: 'none' }, [
          effect('enqueue'),
        ]);
      }
      return ok(state, id(spec, 'specApprove'), 'human', {
        status: 'planning',
        waitingFor: 'none',
      });
    }
    case 'spec_reject':
      if (!at(state, ['spec_approval'], 'approval')) return notAllowed(state, event);
      return ok(
        state,
        id(spec, 'specReject'),
        'human',
        { status: 'spec_writing', waitingFor: 'none' },
        [
          effect('mark_rejected'),
          effect('comment', { commentKind: 'system', code: 'spec_rejected' }),
        ],
      );
    case 'plan_ready': {
      if (!at(state, ['planning'])) return notAllowed(state, event);
      if (spec.mandatoryApproval && !ctx.specApprovalValid) {
        return guardFailed('approval_missing', '유효한 spec 승인 기록이 없다(9.1절)');
      }
      if (event.confirmPlan) {
        return ok(
          state,
          id(spec, 'planReady'),
          'ai',
          { waitingFor: 'action', holdReason: 'plan_confirm' },
          [effect('notify', { event: 'action_required' })],
        );
      }
      return ok(state, id(spec, 'planReady'), 'ai', { status: 'implementing' });
    }
    case 'plan_start':
      if (!at(state, ['planning'], 'action', 'plan_confirm')) return notAllowed(state, event);
      return ok(state, id(spec, 'planReady'), 'human', {
        status: 'implementing',
        waitingFor: 'none',
      });
    case 'replan': {
      const planConfirm = at(state, ['planning'], 'action', 'plan_confirm');
      const implementingStuck =
        state.status === 'implementing' &&
        (state.waitingFor === 'action' || ctx.childActionWaiting);
      if (!planConfirm && !implementingStuck) return notAllowed(state, event);
      if (!planConfirm && !ctx.noActiveRuns) {
        return guardFailed('runs_active', '상위·하위의 실행 중 run이 끝난 뒤에 재계획할 수 있다');
      }
      if (spec.mandatoryApproval && !ctx.specApprovalValid) {
        return guardFailed('approval_missing', '유효한 spec 승인 기록이 없다(9.1절)');
      }
      return ok(state, id(spec, 'replan'), 'human', { status: 'planning', waitingFor: 'none' }, [
        effect('cancel_children', { resolution: 'replanned' }),
        effect('enqueue'),
      ]);
    }
    case 'children_all_canceled':
      if (!at(state, ['implementing'])) return notAllowed(state, event);
      return ok(
        state,
        'W-NO-SUBTASKS',
        'system',
        { waitingFor: 'action', holdReason: 'no_subtasks' },
        [effect('notify', { event: 'action_required' })],
      );
    case 'children_done': {
      if (!at(state, ['implementing'])) return notAllowed(state, event);
      const c = ctx.children;
      // 8.3절: 취소 제외 1개 이상 모두 done + 실행·대기 작업 없음 + waitingFor=none(위에서 확인) + 승인 요청 없음
      if (!c || c.nonCanceled < 1 || !c.allDone || c.hasActiveJobs || ctx.hasPendingApproval) {
        return guardFailed('children_incomplete', '하위 티켓 완료 조건(8.3절)을 만족하지 않는다');
      }
      return ok(state, id(spec, 'childrenDone'), 'system', {
        status: spec.documenting ? 'documenting' : 'merging',
      });
    }
    case 'spec_changed': {
      const phases = spec.documenting
        ? (['implementing', 'documenting'] as const)
        : (['implementing'] as const);
      if (!at(state, phases)) return notAllowed(state, event);
      return ok(
        state,
        id(spec, 'specChanged'),
        'system',
        { status: 'spec_approval', waitingFor: 'approval' },
        [
          effect('create_approval', { approvalKind: 'spec', returnStatus: state.status }),
          effect('notify', { event: 'approval_request' }),
        ],
      );
    }
    case 'request_changed':
      if (!at(state, phasesOf(spec))) return notAllowed(state, event);
      if (!ctx.noActiveRuns)
        return guardFailed('runs_active', '실행 중 run이 끝난 뒤에 멈출 수 있다');
      return ok(
        state,
        'W-REQUEST-CHANGED',
        'system',
        { waitingFor: 'action', holdReason: 'request_changed' },
        [effect('notify', { event: 'action_required' })],
      );
    case 'rewrite_spec':
      if (!at(state, phasesOf(spec), 'action', 'request_changed')) return notAllowed(state, event);
      return ok(
        state,
        id(spec, 'rewrite'),
        'human',
        { status: 'spec_writing', waitingFor: 'none' },
        [effect('expire_approval'), effect('enqueue')],
      );
    case 'keep_spec':
      if (!at(state, phasesOf(spec), 'action', 'request_changed')) return notAllowed(state, event);
      return ok(state, 'W-KEEP-SPEC', 'human', { waitingFor: 'none' }, [effect('enqueue')]);
    case 'guide_done': {
      if (!spec.documenting || !at(state, ['documenting'])) return notAllowed(state, event);
      const notNeeded = spec.guideAllowsNotNeeded && !!event.notNeededReason?.trim();
      if (!event.docsUpdated && !notNeeded) {
        return guardFailed('guide_incomplete', '가이드 본문이 없거나 "갱신 불필요" 사유가 없다');
      }
      return ok(
        state,
        id(spec, 'guideDone'),
        'ai',
        { status: 'merging' },
        notNeeded && !event.docsUpdated
          ? [effect('comment', { commentKind: 'ai', code: 'guide_not_needed' })]
          : [],
      );
    }
    case 'merge_check_failed': {
      if (!at(state, ['merging'])) return notAllowed(state, event);
      if (ctx.mergeApplied) return guardFailed('merge_applied', '이미 머지가 반영되었다');
      // T-NEW-12: auto_fix_count가 maxRetries 이하인 동안만 자동 추가. 초과는 T-C-06(호출자가 run_failed로 처리).
      if ((ctx.autoFixCount ?? 0) > (ctx.maxRetries ?? 0)) {
        return guardFailed('auto_fix_exhausted', '자동 수정 횟수가 상한을 넘었다');
      }
      return ok(state, id(spec, 'mergeFix'), 'system', { status: 'implementing' }, [
        effect('add_fix_subtask', { persona: 'impl_general' }),
        effect('increment_auto_fix'),
        effect('enqueue'),
      ]);
    }
    case 'merge_done':
      if (!at(state, ['merging'])) return notAllowed(state, event);
      return ok(
        state,
        id(spec, 'mergeDone'),
        'system',
        { status: 'done', waitingFor: 'none', resolution: 'completed' },
        [effect('notify', { event: 'ticket_done' })],
      );
    default:
      return null;
  }
}
