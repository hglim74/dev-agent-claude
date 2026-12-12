// 05 3~10절: 상태 머신이 받는 사건과 전이가 요구하는 부수 작업(effect)의 정의.
// 상태 머신은 순수 함수이므로 부수 작업은 "무엇을 해야 하는가"만 값으로 돌려주고,
// 실제 실행(DB 기록·큐·프로세스 종료·코멘트)은 호출자(workflows 서비스·큐·엔진)가 한다.

import type { Resolution, SpecVerdict } from '@devserver/shared';

/** 전이 주체(05 2.1절). `claude`가 상태를 직접 바꾸지 않는다(INH-07) — AI는 판정 결과를 낸 주체일 뿐이다. */
export type Actor = 'human' | 'system' | 'ai';

export type WorkflowEvent =
  // ---- 공통(05 3절) ----
  | { type: 'question'; mode: 'ask' | 'pause' }
  | { type: 'answered' }
  | { type: 'limit_reached'; exhausted: boolean }
  | { type: 'limit_resumed' }
  | { type: 'run_failed'; retriesLeft: boolean }
  | { type: 'server_interrupted'; consecutive: number }
  | { type: 'step_limit' }
  | { type: 'continue_steps' }
  | { type: 'pause' }
  | { type: 'resume' }
  | { type: 'retry' }
  | {
      type: 'cancel';
      resolution?: Extract<Resolution, 'canceled' | 'replanned' | 'parent_canceled'>;
    }
  | { type: 'resource_pause' }
  | { type: 'resource_resume' }
  | { type: 'dependency_canceled' }
  | { type: 'release_dependency' }
  // ---- 요청 티켓 공통 흐름(05 4~7절) ----
  | { type: 'assign' }
  | { type: 'analysis_result'; verdict: SpecVerdict }
  | { type: 'confirm_no_change' }
  | { type: 'reanalyze'; note?: string }
  | { type: 'spec_written' }
  | { type: 'review_done'; approvalRequired: boolean; reviewsSkipped?: boolean }
  | { type: 'spec_approve' }
  | { type: 'spec_reject'; note: string }
  | { type: 'plan_ready'; confirmPlan: boolean }
  | { type: 'plan_start' }
  | { type: 'replan' }
  | { type: 'children_done' }
  | { type: 'children_all_canceled' }
  | { type: 'spec_changed' }
  | { type: 'request_changed' }
  | { type: 'rewrite_spec' }
  | { type: 'keep_spec' }
  | { type: 'guide_done'; docsUpdated: boolean; notNeededReason?: string }
  | { type: 'merge_check_failed' }
  | { type: 'merge_done' }
  | { type: 'push_failed' }
  | { type: 'push_skip_complete' }
  // ---- 릴리즈(05 7절) ----
  | { type: 'version_committed' }
  | { type: 'build_done' }
  | { type: 'test_passed' }
  | { type: 'restart' }
  | { type: 'release_approve' }
  | { type: 'release_reject'; note: string }
  | { type: 'manual_step_required' }
  | { type: 'manual_step_complete' }
  | { type: 'deploy_verified' }
  // ---- 하위·설정 티켓(05 8절) ----
  | { type: 'subtask_done'; verifyPassed: boolean; mergedToParent: boolean }
  | { type: 'wizard_complete' }
  | { type: 'wizard_cancel' };

export type WorkflowEventType = WorkflowEvent['type'];

export type EffectKind =
  | 'enqueue' // 같은 상태에서 대기열에 다시 넣는다(재개·재시도·답변 후 재투입)
  | 'auto_retry' // T-C-05: 반응 없이 자동 재시도(retry 횟수 +1)
  | 'rerun' // 같은 단계 AI run을 다시 실행(다시 분석 등)
  | 'comment' // 코멘트 기록. detail.commentKind·detail.code
  | 'create_decision' // 결정 질문 기록. detail.mode
  | 'schedule_limit_resume' // 한도 해제 시각에 자동 재개
  | 'create_approval' // 승인 요청 생성. detail.approvalKind·detail.returnStatus
  | 'expire_approval'
  | 'expire_questions'
  | 'mark_rejected' // 반려 이력(9.2절 "한 번 반려된 티켓")
  | 'stop_processes'
  | 'remove_jobs'
  | 'cancel_children' // detail.resolution
  | 'preserve_branch'
  | 'reset_retry_count'
  | 'reset_limit_wait_count'
  | 'reset_step_count'
  | 'increment_auto_fix'
  | 'add_fix_subtask' // detail.persona = impl_general
  | 'retry_push'
  | 'notify'; // 알림 이벤트. detail.event

export interface Effect {
  kind: EffectKind;
  detail?: Record<string, string | number | boolean | null>;
}

export const effect = (kind: EffectKind, detail?: Effect['detail']): Effect =>
  detail ? { kind, detail } : { kind };
