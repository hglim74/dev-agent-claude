import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  HOLD_REASONS,
  TICKET_STATUSES,
  TICKET_TYPES,
  WAITING_FOR_VALUES,
  isConsistentWaiting,
  type HoldReason,
  type Resolution,
  type TicketStatus,
  type TicketType,
  type WaitingFor,
} from '@devserver/shared';
import { describe, expect, it } from 'vitest';
import type { WorkflowEvent } from './events.js';
import { checkTicketCreation, kanbanCancel, transition } from './state-machine.js';
import { handleDevFlow, type DevFlowSpec } from './transitions/dev-flow.js';
import { transitionApply, type ApplyEvent } from './transitions/apply.js';
import type { TicketState, WorkflowContext } from './types.js';

const covered = new Set<string>();

function st(
  type: TicketType,
  status: TicketStatus,
  waitingFor: WaitingFor = 'none',
  holdReason: HoldReason | null = null,
  resolution: Resolution | null = null,
): TicketState {
  return { type, status, waitingFor, holdReason, resolution };
}

interface Expect {
  rule: string;
  status?: TicketStatus;
  waiting?: WaitingFor;
  hold?: HoldReason | null;
  resolution?: Resolution | null;
  actor?: 'human' | 'system' | 'ai';
  effects?: string[];
}

function run(state: TicketState, event: WorkflowEvent, ctx: WorkflowContext, exp: Expect) {
  const r = transition(state, event, ctx);
  expect(r.ok, JSON.stringify(r)).toBe(true);
  if (!r.ok) return;
  covered.add(r.ruleId);
  expect(r.ruleId).toBe(exp.rule);
  expect(r.next.status).toBe(exp.status ?? state.status);
  expect(r.next.waitingFor).toBe(exp.waiting ?? 'none');
  expect(r.next.holdReason).toBe(exp.hold ?? null);
  expect(r.next.resolution).toBe(exp.resolution ?? null);
  expect(r.statusChanged).toBe(r.next.status !== state.status);
  if (exp.actor) expect(r.actor).toBe(exp.actor);
  if (exp.effects)
    expect(r.effects.map((e) => e.kind)).toEqual(expect.arrayContaining(exp.effects));
  expect(isConsistentWaiting(r.next.waitingFor, r.next.holdReason)).toBe(true);
}

function rejects(
  state: TicketState,
  event: WorkflowEvent,
  ctx: WorkflowContext,
  code: string,
  guard?: string,
) {
  const r = transition(state, event, ctx);
  expect(r.ok).toBe(false);
  if (r.ok) return;
  expect(r.code).toBe(code);
  if (guard) expect(r.guard).toBe(guard);
}

const ND = (s: TicketStatus, w: WaitingFor = 'none', h: HoldReason | null = null) =>
  st('new_dev', s, w, h);
const IS = (s: TicketStatus, w: WaitingFor = 'none', h: HoldReason | null = null) =>
  st('issue', s, w, h);
const EN = (s: TicketStatus, w: WaitingFor = 'none', h: HoldReason | null = null) =>
  st('enhancement', s, w, h);
const RL = (s: TicketStatus, w: WaitingFor = 'none', h: HoldReason | null = null) =>
  st('release', s, w, h);
const SB = (s: TicketStatus, w: WaitingFor = 'none', h: HoldReason | null = null) =>
  st('subtask', s, w, h);

const OKCTX: WorkflowContext = {
  milestone: 'M4',
  dependenciesDone: true,
  noActiveRuns: true,
  approvalTargetMatches: true,
  specApprovalValid: true,
  releaseApprovalValid: true,
  children: { nonCanceled: 2, allDone: true, hasActiveJobs: false },
  autoFixCount: 0,
  maxRetries: 2,
  deployTarget: 'google_play',
  subtaskStartable: true,
};

describe('공통 전이 T-C-01~12 [FR-TKT-1~9·FR-WF-1·2]', () => {
  it('T-C-01·02 결정 질문', () => {
    run(
      ND('spec_writing'),
      { type: 'question', mode: 'ask' },
      {},
      { rule: 'T-C-01', waiting: 'answer', actor: 'ai', effects: ['create_decision'] },
    );
    run(
      ND('spec_writing'),
      { type: 'question', mode: 'pause' },
      {},
      { rule: 'T-C-02', waiting: 'action', hold: 'question_paused' },
    );
    run(
      st('setup', 'open'),
      { type: 'question', mode: 'ask' },
      {},
      { rule: 'T-C-01', waiting: 'answer' },
    );
    rejects(ND('spec_approval', 'approval'), { type: 'question', mode: 'ask' }, {}, 'not_allowed');
    rejects(RL('building'), { type: 'question', mode: 'ask' }, {}, 'not_allowed');
    rejects(ND('open'), { type: 'question', mode: 'ask' }, {}, 'not_allowed');
  });
  it('답변 후 재투입(T-C-01 해제)', () => {
    run(
      ND('spec_writing', 'answer'),
      { type: 'answered' },
      {},
      { rule: 'T-C-01', effects: ['enqueue'] },
    );
    rejects(ND('spec_writing'), { type: 'answered' }, {}, 'not_allowed');
  });
  it('T-C-03·04 사용량 한도', () => {
    run(
      ND('implementing'),
      { type: 'limit_reached', exhausted: false },
      {},
      { rule: 'T-C-03', waiting: 'limit', effects: ['schedule_limit_resume'] },
    );
    run(
      ND('implementing'),
      { type: 'limit_reached', exhausted: true },
      {},
      { rule: 'T-C-04', waiting: 'action', hold: 'limit_exhausted' },
    );
    run(
      ND('implementing', 'limit'),
      { type: 'limit_resumed' },
      {},
      { rule: 'T-C-03', effects: ['enqueue'] },
    );
    rejects(
      ND('implementing', 'action', 'paused'),
      { type: 'limit_reached', exhausted: false },
      {},
      'not_allowed',
    );
    rejects(ND('implementing'), { type: 'limit_resumed' }, {}, 'not_allowed');
    rejects(RL('merging'), { type: 'limit_reached', exhausted: false }, {}, 'not_allowed');
  });
  it('T-C-05·06 실패', () => {
    run(
      ND('spec_writing'),
      { type: 'run_failed', retriesLeft: true },
      {},
      { rule: 'T-C-05', effects: ['auto_retry'] },
    );
    run(
      RL('building'),
      { type: 'run_failed', retriesLeft: false },
      {},
      { rule: 'T-C-06', waiting: 'action', hold: 'failed', effects: ['comment'] },
    );
    rejects(
      ND('spec_writing', 'answer'),
      { type: 'run_failed', retriesLeft: false },
      {},
      'not_allowed',
    );
  });
  it('T-C-07 서버 중단: 3회 연속이면 interrupted', () => {
    run(
      ND('implementing'),
      { type: 'server_interrupted', consecutive: 2 },
      {},
      { rule: 'T-C-07', effects: ['enqueue'] },
    );
    run(
      ND('implementing'),
      { type: 'server_interrupted', consecutive: 3 },
      {},
      { rule: 'T-C-07', waiting: 'action', hold: 'interrupted' },
    );
    rejects(
      ND('implementing', 'limit'),
      { type: 'server_interrupted', consecutive: 1 },
      {},
      'not_allowed',
    );
  });
  it('T-C-08 항목 수 상한과 계속', () => {
    run(
      ND('implementing'),
      { type: 'step_limit' },
      {},
      { rule: 'T-C-08', waiting: 'action', hold: 'step_limit' },
    );
    run(
      IS('spec_writing'),
      { type: 'step_limit' },
      {},
      { rule: 'T-C-08', waiting: 'action', hold: 'step_limit' },
    );
    run(
      ND('implementing', 'action', 'step_limit'),
      { type: 'continue_steps' },
      {},
      { rule: 'T-C-08', effects: ['reset_step_count'] },
    );
    rejects(ND('planning'), { type: 'step_limit' }, {}, 'not_allowed');
    rejects(RL('building'), { type: 'step_limit' }, {}, 'not_allowed');
    rejects(ND('implementing'), { type: 'continue_steps' }, {}, 'not_allowed');
  });
  it('T-C-09 일시정지와 재개', () => {
    run(
      ND('implementing'),
      { type: 'pause' },
      {},
      { rule: 'T-C-09', waiting: 'action', hold: 'paused', actor: 'human' },
    );
    run(
      ND('implementing', 'resource'),
      { type: 'pause' },
      {},
      { rule: 'T-C-09', waiting: 'action', hold: 'paused' },
    );
    run(
      ND('spec_approval', 'approval'),
      { type: 'pause' },
      {},
      { rule: 'T-C-09', waiting: 'action', hold: 'paused' },
    );
    run(
      RL('manual_step', 'action', 'manual_step'),
      { type: 'pause' },
      {},
      { rule: 'T-C-09', waiting: 'action', hold: 'paused' },
    );
    rejects(
      ND('implementing', 'action', 'failed'),
      { type: 'pause' },
      {},
      'guard',
      'already_waiting_action',
    );

    run(
      ND('implementing', 'action', 'paused'),
      { type: 'resume' },
      {},
      { rule: 'W-RESUME', effects: ['enqueue'] },
    );
    run(
      ND('implementing', 'action', 'paused'),
      { type: 'resume' },
      { pendingQuestion: true },
      { rule: 'W-RESUME', waiting: 'answer' },
    );
    run(
      ND('spec_approval', 'action', 'paused'),
      { type: 'resume' },
      {},
      { rule: 'W-RESUME', waiting: 'approval' },
    );
    run(
      RL('release_approval', 'action', 'paused'),
      { type: 'resume' },
      {},
      { rule: 'W-RESUME', waiting: 'approval' },
    );
    run(
      RL('manual_step', 'action', 'paused'),
      { type: 'resume' },
      {},
      { rule: 'W-RESUME', waiting: 'action', hold: 'manual_step' },
    );
    run(
      ND('spec_writing', 'action', 'question_paused'),
      { type: 'resume' },
      { answerSaved: true },
      { rule: 'W-RESUME' },
    );
    rejects(
      ND('spec_writing', 'action', 'question_paused'),
      { type: 'resume' },
      {},
      'guard',
      'answer_not_saved',
    );
    rejects(ND('spec_writing', 'action', 'failed'), { type: 'resume' }, {}, 'not_allowed');
    rejects(ND('spec_writing'), { type: 'resume' }, {}, 'not_allowed');
  });
  it('재시도: failed·interrupted·limit_exhausted·push_failed', () => {
    run(
      ND('implementing', 'action', 'failed'),
      { type: 'retry' },
      {},
      { rule: 'W-RETRY', effects: ['reset_retry_count', 'enqueue'] },
    );
    run(ND('implementing', 'action', 'interrupted'), { type: 'retry' }, {}, { rule: 'W-RETRY' });
    run(
      ND('implementing', 'action', 'limit_exhausted'),
      { type: 'retry' },
      {},
      { rule: 'W-RETRY', effects: ['reset_limit_wait_count'] },
    );
    run(
      ND('merging', 'action', 'push_failed'),
      { type: 'retry' },
      {},
      { rule: 'W-RETRY', effects: ['retry_push'] },
    );
    rejects(ND('implementing', 'action', 'paused'), { type: 'retry' }, {}, 'not_allowed');
    rejects(ND('implementing'), { type: 'retry' }, {}, 'not_allowed');
  });
  it('T-C-10 취소와 10.2절 예외', () => {
    const c = run;
    c(
      ND('implementing'),
      { type: 'cancel' },
      {},
      {
        rule: 'T-C-10',
        status: 'canceled',
        resolution: 'canceled',
        actor: 'human',
        effects: [
          'stop_processes',
          'remove_jobs',
          'expire_questions',
          'expire_approval',
          'cancel_children',
          'preserve_branch',
        ],
      },
    );
    c(
      ND('spec_approval', 'approval'),
      { type: 'cancel' },
      {},
      { rule: 'T-C-10', status: 'canceled', resolution: 'canceled' },
    );
    c(
      ND('merging'),
      { type: 'cancel' },
      { mergeApplied: false },
      { rule: 'T-C-10', status: 'canceled', resolution: 'canceled' },
    );
    c(
      RL('manual_step', 'action', 'manual_step'),
      { type: 'cancel' },
      {},
      { rule: 'T-C-10', status: 'canceled', resolution: 'canceled' },
    );
    c(
      RL('deploying', 'action', 'failed'),
      { type: 'cancel' },
      { remoteNotReflected: true },
      { rule: 'T-C-10', status: 'canceled', resolution: 'canceled' },
    );
    rejects(ND('merging'), { type: 'cancel' }, { mergeApplied: true }, 'guard', 'merge_applied');
    rejects(
      ND('merging', 'action', 'push_failed'),
      { type: 'cancel' },
      {},
      'guard',
      'merge_applied',
    );
    rejects(
      RL('deploying'),
      { type: 'cancel' },
      { uploadRunning: true, remoteNotReflected: true },
      'guard',
      'upload_running',
    );
    rejects(
      RL('deploying'),
      { type: 'cancel' },
      { remoteNotReflected: true },
      'guard',
      'remote_reflected',
    );
    rejects(
      RL('deploying', 'action', 'failed'),
      { type: 'cancel' },
      {},
      'guard',
      'remote_reflected',
    );
    rejects(
      ND('implementing'),
      { type: 'cancel', resolution: 'replanned' },
      {},
      'guard',
      'resolution',
    );
  });
  it('T-C-11·12 자원 일시정지', () => {
    run(
      ND('implementing'),
      { type: 'resource_pause' },
      {},
      { rule: 'T-C-11', waiting: 'resource', hold: null },
    );
    run(RL('building'), { type: 'resource_pause' }, {}, { rule: 'T-C-11', waiting: 'resource' });
    run(
      st('setup', 'open'),
      { type: 'resource_pause' },
      {},
      { rule: 'T-C-11', waiting: 'resource' },
    );
    rejects(RL('merging'), { type: 'resource_pause' }, {}, 'not_allowed');
    rejects(RL('versioning'), { type: 'resource_pause' }, {}, 'not_allowed');
    rejects(RL('deploying'), { type: 'resource_pause' }, {}, 'not_allowed');
    rejects(ND('open'), { type: 'resource_pause' }, {}, 'not_allowed');
    rejects(ND('implementing', 'answer'), { type: 'resource_pause' }, {}, 'not_allowed');
    run(
      ND('implementing', 'resource'),
      { type: 'resource_resume' },
      {},
      { rule: 'T-C-12', effects: ['enqueue'] },
    );
    rejects(ND('implementing'), { type: 'resource_resume' }, {}, 'not_allowed');
  });
  it('선행 티켓 취소와 의존 해제, push 보조 전이', () => {
    run(
      ND('open'),
      { type: 'dependency_canceled' },
      {},
      { rule: 'W-DEP-CANCELED', waiting: 'action', hold: 'dependency_canceled' },
    );
    rejects(ND('spec_writing'), { type: 'dependency_canceled' }, {}, 'not_allowed');
    run(
      ND('open', 'action', 'dependency_canceled'),
      { type: 'release_dependency' },
      {},
      { rule: 'W-DEP-RELEASE' },
    );
    rejects(ND('open'), { type: 'release_dependency' }, {}, 'not_allowed');
    run(
      ND('merging'),
      { type: 'push_failed' },
      {},
      { rule: 'W-PUSH-FAILED', waiting: 'action', hold: 'push_failed' },
    );
    rejects(SB('implementing'), { type: 'push_failed' }, {}, 'not_allowed');
    rejects(ND('implementing'), { type: 'push_failed' }, {}, 'not_allowed');
    run(
      ND('merging', 'action', 'push_failed'),
      { type: 'push_skip_complete' },
      {},
      { rule: 'W-PUSH-SKIP', status: 'done', resolution: 'completed' },
    );
    run(
      RL('merging', 'action', 'push_failed'),
      { type: 'push_skip_complete' },
      {},
      { rule: 'W-PUSH-SKIP', status: 'done', resolution: 'completed' },
    );
    rejects(ND('merging'), { type: 'push_skip_complete' }, {}, 'not_allowed');
  });
});

describe('신규 개발 T-NEW-01~14 [FR-TKT-1~9·FR-WF-1·2]', () => {
  it('정상 흐름 전체', () => {
    run(ND('open'), { type: 'assign' }, OKCTX, {
      rule: 'T-NEW-01',
      status: 'spec_writing',
      actor: 'system',
    });
    rejects(ND('open'), { type: 'assign' }, {}, 'guard', 'dependencies_not_done');
    rejects(ND('spec_writing'), { type: 'assign' }, OKCTX, 'not_allowed');
    run(
      ND('spec_writing'),
      { type: 'spec_written' },
      {},
      { rule: 'T-NEW-02', status: 'spec_review', actor: 'ai' },
    );
    run(
      ND('spec_review'),
      { type: 'review_done', approvalRequired: true },
      {},
      {
        rule: 'T-NEW-03',
        status: 'spec_approval',
        waiting: 'approval',
        effects: ['create_approval', 'notify'],
      },
    );
    run(
      ND('spec_review'),
      { type: 'review_done', approvalRequired: true, reviewsSkipped: true },
      {},
      { rule: 'T-NEW-03', status: 'spec_approval', waiting: 'approval', actor: 'system' },
    );
    rejects(
      ND('spec_review'),
      { type: 'review_done', approvalRequired: false },
      {},
      'guard',
      'approval_mandatory',
    );
    run(ND('spec_approval', 'approval'), { type: 'spec_approve' }, OKCTX, {
      rule: 'T-NEW-04',
      status: 'planning',
      actor: 'human',
    });
    rejects(
      ND('spec_approval', 'approval'),
      { type: 'spec_approve' },
      {},
      'guard',
      'approval_target_changed',
    );
    rejects(
      ND('spec_approval', 'action', 'paused'),
      { type: 'spec_approve' },
      OKCTX,
      'not_allowed',
    );
    run(
      ND('spec_approval', 'approval'),
      { type: 'spec_reject', note: '사유' },
      {},
      { rule: 'T-NEW-05', status: 'spec_writing', effects: ['mark_rejected'] },
    );
    rejects(ND('spec_approval'), { type: 'spec_reject', note: 'x' }, {}, 'not_allowed');
    run(ND('planning'), { type: 'plan_ready', confirmPlan: false }, OKCTX, {
      rule: 'T-NEW-06',
      status: 'implementing',
      actor: 'ai',
    });
    run(ND('planning'), { type: 'plan_ready', confirmPlan: true }, OKCTX, {
      rule: 'T-NEW-06',
      waiting: 'action',
      hold: 'plan_confirm',
    });
    rejects(
      ND('planning'),
      { type: 'plan_ready', confirmPlan: false },
      {},
      'guard',
      'approval_missing',
    );
    run(
      ND('planning', 'action', 'plan_confirm'),
      { type: 'plan_start' },
      {},
      { rule: 'T-NEW-06', status: 'implementing', actor: 'human' },
    );
    rejects(ND('planning'), { type: 'plan_start' }, {}, 'not_allowed');
    run(ND('implementing'), { type: 'children_done' }, OKCTX, {
      rule: 'T-NEW-07',
      status: 'documenting',
    });
    run(
      ND('documenting'),
      { type: 'guide_done', docsUpdated: true },
      {},
      { rule: 'T-NEW-11', status: 'merging' },
    );
    run(
      ND('merging'),
      { type: 'merge_done' },
      {},
      { rule: 'T-NEW-13', status: 'done', resolution: 'completed', effects: ['notify'] },
    );
  });
  it('T-NEW-08 재계획', () => {
    run(ND('implementing', 'action', 'failed'), { type: 'replan' }, OKCTX, {
      rule: 'T-NEW-08',
      status: 'planning',
      effects: ['cancel_children'],
    });
    run(
      ND('implementing'),
      { type: 'replan' },
      { ...OKCTX, childActionWaiting: true },
      { rule: 'T-NEW-08', status: 'planning' },
    );
    run(ND('implementing', 'action', 'no_subtasks'), { type: 'replan' }, OKCTX, {
      rule: 'T-NEW-08',
      status: 'planning',
    });
    run(
      ND('planning', 'action', 'plan_confirm'),
      { type: 'replan' },
      { ...OKCTX, noActiveRuns: false },
      { rule: 'T-NEW-08', status: 'planning' },
    );
    rejects(
      ND('implementing', 'action', 'failed'),
      { type: 'replan' },
      { ...OKCTX, noActiveRuns: false },
      'guard',
      'runs_active',
    );
    rejects(
      ND('implementing', 'action', 'failed'),
      { type: 'replan' },
      { ...OKCTX, specApprovalValid: false },
      'guard',
      'approval_missing',
    );
    rejects(ND('implementing'), { type: 'replan' }, OKCTX, 'not_allowed');
  });
  it('T-NEW-09·14 구현 중 spec 변경과 복귀 승인', () => {
    run(
      ND('implementing'),
      { type: 'spec_changed' },
      {},
      {
        rule: 'T-NEW-09',
        status: 'spec_approval',
        waiting: 'approval',
        effects: ['create_approval'],
      },
    );
    run(
      ND('documenting'),
      { type: 'spec_changed' },
      {},
      { rule: 'T-NEW-09', status: 'spec_approval', waiting: 'approval' },
    );
    rejects(ND('planning'), { type: 'spec_changed' }, {}, 'not_allowed');
    run(
      ND('spec_approval', 'approval'),
      { type: 'spec_approve' },
      { ...OKCTX, approvalReturnStatus: 'implementing' },
      { rule: 'T-NEW-14', status: 'implementing' },
    );
    run(
      ND('spec_approval', 'approval'),
      { type: 'spec_approve' },
      { ...OKCTX, approvalReturnStatus: 'documenting' },
      { rule: 'T-NEW-14', status: 'documenting' },
    );
  });
  it('T-NEW-10 요청 변경과 spec 다시 작성', () => {
    for (const s of ['planning', 'implementing', 'documenting'] as const) {
      run(ND(s), { type: 'request_changed' }, OKCTX, {
        rule: 'W-REQUEST-CHANGED',
        waiting: 'action',
        hold: 'request_changed',
      });
      run(
        ND(s, 'action', 'request_changed'),
        { type: 'rewrite_spec' },
        {},
        { rule: 'T-NEW-10', status: 'spec_writing', effects: ['expire_approval'] },
      );
      run(ND(s, 'action', 'request_changed'), { type: 'keep_spec' }, {}, { rule: 'W-KEEP-SPEC' });
    }
    rejects(ND('implementing'), { type: 'request_changed' }, {}, 'guard', 'runs_active');
    rejects(ND('merging'), { type: 'request_changed' }, OKCTX, 'not_allowed');
    rejects(
      ND('merging', 'action', 'request_changed'),
      { type: 'rewrite_spec' },
      {},
      'not_allowed',
    );
    rejects(ND('implementing'), { type: 'keep_spec' }, {}, 'not_allowed');
  });
  it('T-NEW-07 완료 조건(8.3절)과 하위 전원 취소', () => {
    const bad: WorkflowContext[] = [
      {},
      { children: { nonCanceled: 0, allDone: true, hasActiveJobs: false } },
      { children: { nonCanceled: 2, allDone: false, hasActiveJobs: false } },
      { children: { nonCanceled: 2, allDone: true, hasActiveJobs: true } },
      {
        children: { nonCanceled: 2, allDone: true, hasActiveJobs: false },
        hasPendingApproval: true,
      },
    ];
    for (const c of bad)
      rejects(ND('implementing'), { type: 'children_done' }, c, 'guard', 'children_incomplete');
    rejects(ND('implementing', 'resource'), { type: 'children_done' }, OKCTX, 'not_allowed');
    run(
      ND('implementing'),
      { type: 'children_all_canceled' },
      {},
      { rule: 'W-NO-SUBTASKS', waiting: 'action', hold: 'no_subtasks' },
    );
    rejects(ND('planning'), { type: 'children_all_canceled' }, {}, 'not_allowed');
  });
  it('T-NEW-11 가이드는 본문이 필수, T-NEW-12 머지 실패', () => {
    rejects(
      ND('documenting'),
      { type: 'guide_done', docsUpdated: false, notNeededReason: '변화 없음' },
      {},
      'guard',
      'guide_incomplete',
    );
    rejects(ND('implementing'), { type: 'guide_done', docsUpdated: true }, {}, 'not_allowed');
    run(ND('merging'), { type: 'merge_check_failed' }, OKCTX, {
      rule: 'T-NEW-12',
      status: 'implementing',
      effects: ['add_fix_subtask', 'increment_auto_fix'],
    });
    run(
      ND('merging'),
      { type: 'merge_check_failed' },
      { autoFixCount: 2, maxRetries: 2 },
      { rule: 'T-NEW-12', status: 'implementing' },
    );
    run(
      ND('merging'),
      { type: 'merge_check_failed' },
      {},
      { rule: 'T-NEW-12', status: 'implementing' },
    );
    rejects(
      ND('merging'),
      { type: 'merge_check_failed' },
      { autoFixCount: 3, maxRetries: 2 },
      'guard',
      'auto_fix_exhausted',
    );
    rejects(
      ND('merging'),
      { type: 'merge_check_failed' },
      { mergeApplied: true },
      'guard',
      'merge_applied',
    );
    rejects(ND('implementing'), { type: 'merge_check_failed' }, {}, 'not_allowed');
    rejects(ND('implementing'), { type: 'merge_done' }, {}, 'not_allowed');
  });
});

describe('이슈 T-ISS-01~17 [FR-TKT-1~9·FR-WF-1·2]', () => {
  it('분석 판정 분기', () => {
    run(IS('open'), { type: 'assign' }, OKCTX, { rule: 'T-ISS-01', status: 'analyzing' });
    run(
      IS('analyzing'),
      { type: 'analysis_result', verdict: 'change_needed' },
      { milestone: 'M3' },
      { rule: 'T-ISS-02', status: 'spec_writing' },
    );
    run(
      IS('analyzing'),
      { type: 'analysis_result', verdict: 'no_change' },
      {},
      { rule: 'T-ISS-03', status: 'planning' },
    );
    run(
      IS('analyzing'),
      { type: 'analysis_result', verdict: 'no_action' },
      {},
      { rule: 'T-ISS-04', waiting: 'action', hold: 'no_change_needed' },
    );
    run(
      IS('analyzing', 'action', 'no_change_needed'),
      { type: 'confirm_no_change' },
      {},
      { rule: 'T-ISS-04', status: 'done', resolution: 'no_change', actor: 'human' },
    );
    run(
      IS('analyzing', 'action', 'no_change_needed'),
      { type: 'reanalyze', note: '의견' },
      {},
      { rule: 'W-REANALYZE', effects: ['rerun'] },
    );
    run(
      IS('analyzing', 'action', 'no_change_needed'),
      { type: 'reanalyze' },
      {},
      { rule: 'W-REANALYZE' },
    );
    rejects(IS('analyzing'), { type: 'confirm_no_change' }, {}, 'not_allowed');
    rejects(IS('analyzing'), { type: 'reanalyze' }, {}, 'not_allowed');
    rejects(ND('analyzing'), { type: 'analysis_result', verdict: 'no_change' }, {}, 'not_allowed');
    rejects(IS('planning'), { type: 'analysis_result', verdict: 'no_change' }, {}, 'not_allowed');
  });
  it('M3 전 마일스톤이면 issue의 change_needed는 waitingFor=action + 안내 코멘트', () => {
    for (const ctx of [{ milestone: 'M1' as const }, { milestone: 'M2' as const }]) {
      run(IS('analyzing'), { type: 'analysis_result', verdict: 'change_needed' }, ctx, {
        rule: 'T-ISS-02',
        waiting: 'action',
        hold: 'failed',
        effects: ['comment'],
      });
    }
  });
  it('M3부터(기본값 포함) issue의 change_needed는 spec_writing으로 간다(T-ISS-02)', () => {
    for (const ctx of [{}, { milestone: 'M3' as const }]) {
      run(IS('analyzing'), { type: 'analysis_result', verdict: 'change_needed' }, ctx, {
        rule: 'T-ISS-02',
        status: 'spec_writing',
      });
    }
  });
  it('spec 단계와 조건부 승인', () => {
    run(
      IS('spec_writing'),
      { type: 'spec_written' },
      {},
      { rule: 'T-ISS-05', status: 'spec_review' },
    );
    run(
      IS('spec_review'),
      { type: 'review_done', approvalRequired: true },
      {},
      { rule: 'T-ISS-06', status: 'spec_approval', waiting: 'approval' },
    );
    run(
      IS('spec_review'),
      { type: 'review_done', approvalRequired: false },
      {},
      { rule: 'T-ISS-07', status: 'planning', effects: ['comment'] },
    );
    run(IS('spec_approval', 'approval'), { type: 'spec_approve' }, OKCTX, {
      rule: 'T-ISS-08',
      status: 'planning',
    });
    run(
      IS('spec_approval', 'approval'),
      { type: 'spec_reject', note: 'x' },
      {},
      { rule: 'T-ISS-09', status: 'spec_writing' },
    );
    run(
      IS('spec_approval', 'approval'),
      { type: 'spec_approve' },
      { ...OKCTX, approvalReturnStatus: 'implementing' },
      { rule: 'T-ISS-17', status: 'implementing' },
    );
    rejects(
      IS('spec_approval', 'approval'),
      { type: 'spec_approve' },
      { ...OKCTX, approvalReturnStatus: 'documenting' },
      'guard',
      'no_documenting',
    );
  });
  it('계획·구현·머지', () => {
    run(
      IS('planning'),
      { type: 'plan_ready', confirmPlan: false },
      {},
      { rule: 'T-ISS-10', status: 'implementing' },
    );
    run(IS('implementing', 'action', 'failed'), { type: 'replan' }, OKCTX, {
      rule: 'T-ISS-11',
      status: 'planning',
    });
    run(
      IS('implementing'),
      { type: 'spec_changed' },
      {},
      { rule: 'T-ISS-12', status: 'spec_approval', waiting: 'approval' },
    );
    rejects(IS('documenting'), { type: 'spec_changed' }, {}, 'not_allowed');
    run(
      IS('implementing', 'action', 'request_changed'),
      { type: 'rewrite_spec' },
      {},
      { rule: 'T-ISS-13', status: 'spec_writing' },
    );
    run(
      IS('planning', 'action', 'request_changed'),
      { type: 'rewrite_spec' },
      {},
      { rule: 'T-ISS-13', status: 'spec_writing' },
    );
    rejects(
      IS('documenting', 'action', 'request_changed'),
      { type: 'rewrite_spec' },
      {},
      'not_allowed',
    );
    run(IS('implementing'), { type: 'children_done' }, OKCTX, {
      rule: 'T-ISS-14',
      status: 'merging',
    });
    run(IS('merging'), { type: 'merge_check_failed' }, OKCTX, {
      rule: 'T-ISS-15',
      status: 'implementing',
    });
    run(
      IS('merging'),
      { type: 'merge_done' },
      {},
      { rule: 'T-ISS-16', status: 'done', resolution: 'completed' },
    );
    rejects(IS('documenting'), { type: 'guide_done', docsUpdated: true }, {}, 'not_allowed');
  });
});

describe('추가 개발 T-ENH-01~18 [FR-TKT-1~9·FR-WF-1·2]', () => {
  it('전이 전체', () => {
    run(EN('open'), { type: 'assign' }, OKCTX, { rule: 'T-ENH-01', status: 'analyzing' });
    run(
      EN('analyzing'),
      { type: 'analysis_result', verdict: 'change_needed' },
      {},
      { rule: 'T-ENH-02', status: 'spec_writing' },
    );
    run(
      EN('analyzing'),
      { type: 'analysis_result', verdict: 'no_change' },
      {},
      { rule: 'T-ENH-03', status: 'planning' },
    );
    run(
      EN('analyzing', 'action', 'no_change_needed'),
      { type: 'confirm_no_change' },
      {},
      { rule: 'T-ENH-04', status: 'done', resolution: 'no_change' },
    );
    run(
      EN('spec_writing'),
      { type: 'spec_written' },
      {},
      { rule: 'T-ENH-05', status: 'spec_review' },
    );
    run(
      EN('spec_review'),
      { type: 'review_done', approvalRequired: true },
      {},
      { rule: 'T-ENH-06', status: 'spec_approval', waiting: 'approval' },
    );
    run(
      EN('spec_review'),
      { type: 'review_done', approvalRequired: false },
      {},
      { rule: 'T-ENH-07', status: 'planning' },
    );
    run(EN('spec_approval', 'approval'), { type: 'spec_approve' }, OKCTX, {
      rule: 'T-ENH-08',
      status: 'planning',
    });
    run(
      EN('spec_approval', 'approval'),
      { type: 'spec_reject', note: 'x' },
      {},
      { rule: 'T-ENH-09', status: 'spec_writing' },
    );
    run(
      EN('planning'),
      { type: 'plan_ready', confirmPlan: false },
      {},
      { rule: 'T-ENH-10', status: 'implementing' },
    );
    run(EN('implementing', 'action', 'failed'), { type: 'replan' }, OKCTX, {
      rule: 'T-ENH-11',
      status: 'planning',
    });
    run(
      EN('documenting'),
      { type: 'spec_changed' },
      {},
      { rule: 'T-ENH-12', status: 'spec_approval', waiting: 'approval' },
    );
    run(
      EN('documenting', 'action', 'request_changed'),
      { type: 'rewrite_spec' },
      {},
      { rule: 'T-ENH-13', status: 'spec_writing' },
    );
    run(EN('implementing'), { type: 'children_done' }, OKCTX, {
      rule: 'T-ENH-14',
      status: 'documenting',
    });
    run(
      EN('documenting'),
      { type: 'guide_done', docsUpdated: true },
      {},
      { rule: 'T-ENH-15', status: 'merging' },
    );
    run(
      EN('documenting'),
      { type: 'guide_done', docsUpdated: false, notNeededReason: '변화 없음' },
      {},
      { rule: 'T-ENH-15', status: 'merging', effects: ['comment'] },
    );
    rejects(
      EN('documenting'),
      { type: 'guide_done', docsUpdated: false },
      {},
      'guard',
      'guide_incomplete',
    );
    rejects(
      EN('documenting'),
      { type: 'guide_done', docsUpdated: false, notNeededReason: '  ' },
      {},
      'guard',
      'guide_incomplete',
    );
    run(EN('merging'), { type: 'merge_check_failed' }, OKCTX, {
      rule: 'T-ENH-16',
      status: 'implementing',
    });
    run(
      EN('merging'),
      { type: 'merge_done' },
      {},
      { rule: 'T-ENH-17', status: 'done', resolution: 'completed' },
    );
    run(
      EN('spec_approval', 'approval'),
      { type: 'spec_approve' },
      { ...OKCTX, approvalReturnStatus: 'documenting' },
      { rule: 'T-ENH-18', status: 'documenting' },
    );
  });
  it('ID가 없는 전이를 요청하면 설정 오류로 던진다', () => {
    const spec: DevFlowSpec = {
      analysis: false,
      documenting: false,
      mandatoryApproval: false,
      specChangeSince: null,
      guideAllowsNotNeeded: false,
      ids: {},
    };
    expect(() => handleDevFlow(spec, ND('open'), { type: 'assign' }, OKCTX)).toThrow(
      '전이 ID 누락',
    );
  });
});

describe('릴리즈 T-REL-01~12 [FR-TKT-1~9·FR-WF-1·2]', () => {
  it('정상 흐름', () => {
    run(RL('open'), { type: 'assign' }, OKCTX, { rule: 'T-REL-01', status: 'versioning' });
    rejects(RL('open'), { type: 'assign' }, {}, 'guard', 'dependencies_not_done');
    rejects(RL('versioning'), { type: 'assign' }, OKCTX, 'not_allowed');
    run(
      RL('versioning'),
      { type: 'version_committed' },
      {},
      { rule: 'T-REL-02', status: 'building' },
    );
    run(RL('building'), { type: 'build_done' }, {}, { rule: 'T-REL-03', status: 'testing' });
    run(
      RL('testing'),
      { type: 'test_passed' },
      { testCommandEmpty: true },
      {
        rule: 'T-REL-04',
        status: 'release_approval',
        waiting: 'approval',
        effects: ['create_approval'],
      },
    );
    run(
      RL('testing'),
      { type: 'test_passed' },
      {},
      { rule: 'T-REL-04', status: 'release_approval', waiting: 'approval' },
    );
    run(RL('release_approval', 'approval'), { type: 'release_approve' }, OKCTX, {
      rule: 'T-REL-06',
      status: 'merging',
      actor: 'human',
    });
    run(RL('merging'), { type: 'merge_done' }, OKCTX, { rule: 'T-REL-08', status: 'deploying' });
    run(
      RL('merging'),
      { type: 'merge_done' },
      { ...OKCTX, deployTarget: 'none' },
      { rule: 'T-REL-09', status: 'done', resolution: 'completed' },
    );
    run(
      RL('merging'),
      { type: 'merge_done' },
      { releaseApprovalValid: true },
      { rule: 'T-REL-09', status: 'done', resolution: 'completed' },
    );
    rejects(
      RL('merging'),
      { type: 'merge_done' },
      { deployTarget: 'none' },
      'guard',
      'approval_missing',
    );
    run(
      RL('deploying'),
      { type: 'manual_step_required' },
      {},
      { rule: 'T-REL-10', status: 'manual_step', waiting: 'action', hold: 'manual_step' },
    );
    run(
      RL('manual_step', 'action', 'manual_step'),
      { type: 'manual_step_complete' },
      {},
      { rule: 'T-REL-11', status: 'deploying' },
    );
    run(RL('deploying'), { type: 'deploy_verified' }, OKCTX, {
      rule: 'T-REL-12',
      status: 'done',
      resolution: 'completed',
    });
    rejects(RL('deploying'), { type: 'deploy_verified' }, {}, 'guard', 'approval_missing');
    rejects(RL('building'), { type: 'deploy_verified' }, OKCTX, 'not_allowed');
    rejects(RL('building'), { type: 'version_committed' }, {}, 'not_allowed');
    rejects(RL('versioning'), { type: 'build_done' }, {}, 'not_allowed');
    rejects(RL('building'), { type: 'test_passed' }, {}, 'not_allowed');
    rejects(RL('versioning'), { type: 'manual_step_required' }, {}, 'not_allowed');
    rejects(RL('deploying'), { type: 'manual_step_complete' }, {}, 'not_allowed');
  });
  it('T-REL-05 다시 시작', () => {
    run(
      RL('building', 'action', 'failed'),
      { type: 'restart' },
      {},
      { rule: 'T-REL-05', status: 'versioning' },
    );
    run(
      RL('testing', 'action', 'failed'),
      { type: 'restart' },
      {},
      { rule: 'T-REL-05', status: 'versioning' },
    );
    run(
      RL('merging', 'action', 'failed'),
      { type: 'restart' },
      {},
      { rule: 'T-REL-05', status: 'versioning' },
    );
    run(
      RL('versioning', 'action', 'release_rework'),
      { type: 'restart' },
      {},
      { rule: 'T-REL-05', status: 'versioning' },
    );
    rejects(
      RL('merging', 'action', 'failed'),
      { type: 'restart' },
      { mergeApplied: true },
      'not_allowed',
    );
    rejects(RL('building'), { type: 'restart' }, {}, 'not_allowed');
    rejects(RL('versioning', 'action', 'failed'), { type: 'restart' }, {}, 'not_allowed');
  });
  it('T-REL-06·07 승인 대상 불일치와 반려', () => {
    run(
      RL('release_approval', 'approval'),
      { type: 'release_approve' },
      { approvalTargetMatches: false },
      {
        rule: 'T-REL-06',
        status: 'versioning',
        waiting: 'action',
        hold: 'release_rework',
        actor: 'system',
        effects: ['expire_approval'],
      },
    );
    run(
      RL('release_approval', 'approval'),
      { type: 'release_reject', note: '사유' },
      {},
      { rule: 'T-REL-07', status: 'versioning', waiting: 'action', hold: 'release_rework' },
    );
    rejects(
      RL('release_approval', 'action', 'paused'),
      { type: 'release_approve' },
      OKCTX,
      'not_allowed',
    );
    rejects(RL('release_approval'), { type: 'release_reject', note: 'x' }, {}, 'not_allowed');
  });
});

describe('하위·설정 티켓 [FR-TKT-1~9·FR-WF-1·2]', () => {
  it('T-SUB-01~03', () => {
    run(SB('open'), { type: 'assign' }, OKCTX, { rule: 'T-SUB-01', status: 'implementing' });
    rejects(SB('open'), { type: 'assign' }, {}, 'guard', 'not_startable');
    rejects(SB('implementing'), { type: 'assign' }, OKCTX, 'not_allowed');
    run(
      SB('implementing'),
      { type: 'subtask_done', verifyPassed: true, mergedToParent: true },
      {},
      { rule: 'T-SUB-02', status: 'done', resolution: 'completed' },
    );
    rejects(
      SB('implementing'),
      { type: 'subtask_done', verifyPassed: false, mergedToParent: true },
      {},
      'guard',
      'not_merged',
    );
    rejects(
      SB('implementing'),
      { type: 'subtask_done', verifyPassed: true, mergedToParent: false },
      {},
      'guard',
      'not_merged',
    );
    rejects(
      SB('open'),
      { type: 'subtask_done', verifyPassed: true, mergedToParent: true },
      {},
      'not_allowed',
    );
    run(
      SB('open'),
      { type: 'cancel' },
      {},
      { rule: 'T-SUB-03', status: 'canceled', resolution: 'canceled', actor: 'human' },
    );
    run(
      SB('implementing'),
      { type: 'cancel', resolution: 'replanned' },
      {},
      { rule: 'T-SUB-03', status: 'canceled', resolution: 'replanned', actor: 'system' },
    );
    run(
      SB('implementing', 'resource'),
      { type: 'cancel', resolution: 'parent_canceled' },
      {},
      { rule: 'T-SUB-03', status: 'canceled', resolution: 'parent_canceled' },
    );
    // 질문·한도·자원 정지는 하위 티켓의 waitingFor에 기록된다
    run(
      SB('implementing'),
      { type: 'resource_pause' },
      {},
      { rule: 'T-C-11', waiting: 'resource' },
    );
    rejects(SB('implementing'), { type: 'step_limit' }, {}, 'not_allowed');
  });
  it('설정 티켓은 마법사로만 종료', () => {
    run(
      st('setup', 'open'),
      { type: 'wizard_complete' },
      {},
      { rule: 'W-SETUP-DONE', status: 'done', resolution: 'completed' },
    );
    run(
      st('setup', 'open'),
      { type: 'wizard_cancel' },
      {},
      { rule: 'W-SETUP-CANCEL', status: 'canceled', resolution: 'canceled' },
    );
    rejects(st('setup', 'open'), { type: 'cancel' }, {}, 'guard', 'setup_cancel_via_wizard');
    rejects(
      st('setup', 'open', 'action', 'failed'),
      { type: 'wizard_complete' },
      {},
      'not_allowed',
    );
    rejects(st('setup', 'open', 'resource'), { type: 'wizard_cancel' }, {}, 'not_allowed');
    rejects(st('setup', 'open'), { type: 'assign' }, OKCTX, 'not_allowed');
  });
});

describe('applyState T-APL-01~12 [FR-TKT-1~9·FR-WF-1·2]', () => {
  const ticket = {
    type: 'issue',
    origin: 'system',
    status: 'done',
    resolution: 'completed',
  } as const;
  const rule = (
    cur: Parameters<typeof transitionApply>[0],
    ev: ApplyEvent,
    id: string,
    next: string,
  ) => {
    const r = transitionApply(cur, ev);
    expect(r.ok, JSON.stringify(r)).toBe(true);
    if (!r.ok) return;
    covered.add(r.ruleId);
    expect([r.ruleId, r.next]).toEqual([id, next]);
  };
  const no = (cur: Parameters<typeof transitionApply>[0], ev: ApplyEvent, code = 'not_allowed') => {
    const r = transitionApply(cur, ev);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe(code);
  };
  it('전이표', () => {
    rule(null, { type: 'evaluate_start', ticket }, 'T-APL-01', 'evaluating');
    rule('evaluating', { type: 'auto_pass' }, 'T-APL-02', 'queued');
    rule('evaluating', { type: 'need_approval' }, 'T-APL-03', 'approval_waiting');
    rule(
      'approval_waiting',
      { type: 'approve', reauthenticated: true, targetMatches: true },
      'T-APL-04',
      'queued',
    );
    rule('approval_waiting', { type: 'reject', note: 'x' }, 'T-APL-05', 'rejected');
    rule('queued', { type: 'auto_apply_disabled' }, 'T-APL-06', 'approval_waiting');
    rule('queued', { type: 'start' }, 'T-APL-07', 'applying');
    rule('queued', { type: 'prepare_failed' }, 'T-APL-08', 'failed');
    rule('applying', { type: 'applied' }, 'T-APL-09', 'applied');
    rule('applying', { type: 'apply_failed' }, 'T-APL-10', 'failed');
    rule('applying', { type: 'rolled_back' }, 'T-APL-11', 'rolled_back');
    for (const cur of ['approval_waiting', 'rejected', 'failed', 'rolled_back'] as const) {
      rule(cur, { type: 'included', by: 'newer_apply' }, 'T-APL-12', 'superseded');
      rule(cur, { type: 'included', by: 'manual_update' }, 'T-APL-12', 'applied');
    }
  });
  it('비허용 조합과 조건', () => {
    no(null, { type: 'evaluate_start', ticket: { ...ticket, resolution: 'no_change' } }, 'guard');
    no(null, { type: 'evaluate_start', ticket: { ...ticket, type: 'enhancement' } }, 'guard');
    no(null, { type: 'evaluate_start', ticket: { ...ticket, origin: 'admin' } }, 'guard');
    no(
      null,
      { type: 'evaluate_start', ticket: { ...ticket, status: 'merging', resolution: null } },
      'guard',
    );
    no('evaluating', { type: 'evaluate_start', ticket });
    no(
      'approval_waiting',
      { type: 'approve', reauthenticated: false, targetMatches: true },
      'guard',
    );
    no(
      'approval_waiting',
      { type: 'approve', reauthenticated: true, targetMatches: false },
      'guard',
    );
    no('queued', { type: 'approve', reauthenticated: true, targetMatches: true });
    for (const cur of ['applied', 'superseded'] as const) {
      for (const ev of [
        { type: 'included', by: 'newer_apply' },
        { type: 'start' },
        { type: 'applied' },
      ] as ApplyEvent[])
        no(cur, ev);
    }
    no('queued', { type: 'included', by: 'newer_apply' });
    no(null, { type: 'included', by: 'newer_apply' });
    no('applying', { type: 'auto_pass' });
    no('queued', { type: 'need_approval' });
    no('evaluating', { type: 'reject', note: 'x' });
    no('evaluating', { type: 'auto_apply_disabled' });
    no('evaluating', { type: 'start' });
    no('evaluating', { type: 'prepare_failed' });
    no('queued', { type: 'applied' });
    no('queued', { type: 'apply_failed' });
    no('queued', { type: 'rolled_back' });
  });
});

describe('종료 상태·생성 검사·칸반 [FR-TKT-1~9·FR-WF-1·2]', () => {
  it('done·canceled는 어떤 사건도 거부', () => {
    for (const type of TICKET_TYPES) {
      for (const status of ['done', 'canceled'] as const) {
        rejects(
          st(type, status, 'none', null, status === 'done' ? 'completed' : 'canceled'),
          { type: 'resume' },
          OKCTX,
          'terminal',
        );
        rejects(st(type, status), { type: 'assign' }, OKCTX, 'terminal');
      }
    }
  });
  it('유형에 없는 상태 조합은 거부', () => {
    rejects(st('subtask', 'merging'), { type: 'pause' }, {}, 'not_allowed');
    rejects(st('issue', 'documenting'), { type: 'cancel' }, {}, 'not_allowed');
    rejects(st('release', 'planning'), { type: 'cancel' }, {}, 'not_allowed');
  });
  it('생성: 마일스톤 미지원 유형은 거부', () => {
    expect(checkTicketCreation({ type: 'issue', origin: 'admin' }).ok).toBe(true);
    expect(checkTicketCreation({ type: 'setup', origin: 'system' }).ok).toBe(true);
    for (const type of ['new_dev', 'enhancement', 'release'] as const) {
      const r = checkTicketCreation({ type, origin: 'admin' }, 'M1');
      expect(r.ok).toBe(false);
    }
    expect(checkTicketCreation({ type: 'new_dev', origin: 'admin' }, 'M2').ok).toBe(true);
    expect(checkTicketCreation({ type: 'enhancement', origin: 'admin' }, 'M2').ok).toBe(false);
    expect(checkTicketCreation({ type: 'release', origin: 'admin' }, 'M4').ok).toBe(true);
    expect(checkTicketCreation({ type: 'issue', origin: 'system' }).ok).toBe(true);
  });
  it('생성: 관리자는 하위·설정 티켓을, AI(plan)는 요청 티켓을 만들 수 없다', () => {
    expect(checkTicketCreation({ type: 'subtask', origin: 'admin' }, 'M4').ok).toBe(false);
    expect(checkTicketCreation({ type: 'setup', origin: 'admin' }, 'M4').ok).toBe(false);
    expect(checkTicketCreation({ type: 'issue', origin: 'plan' }, 'M4').ok).toBe(false);
    expect(checkTicketCreation({ type: 'new_dev', origin: 'system' }, 'M4').ok).toBe(false);
    expect(checkTicketCreation({ type: 'subtask', origin: 'plan' }, 'M4').ok).toBe(true);
  });
  it('칸반 드래그는 취소만', () => {
    const r = kanbanCancel(ND('implementing'));
    expect(r.ok && r.next.status).toBe('canceled');
    expect(kanbanCancel(ND('merging'), { mergeApplied: true }).ok).toBe(false);
    expect(kanbanCancel(ND('done')).ok).toBe(false);
  });
});

// ---- 전수 검사: 05 2.2~8절 다이어그램의 상태 간선 밖으로 나가는 전이는 하나도 없어야 한다 ----

type Edges = Partial<Record<TicketStatus, TicketStatus[]>>;
const CANCELABLE: TicketStatus[] = ['canceled'];
const devEdges: Edges = {
  open: ['spec_writing'],
  spec_writing: ['spec_review'],
  spec_review: ['spec_approval'],
  spec_approval: ['planning', 'spec_writing', 'implementing', 'documenting'],
  planning: ['implementing', 'spec_writing'],
  implementing: ['documenting', 'planning', 'spec_approval', 'spec_writing'],
  documenting: ['spec_approval', 'spec_writing', 'merging'],
  merging: ['implementing', 'done'],
};
const issueEdges: Edges = {
  open: ['analyzing'],
  analyzing: ['spec_writing', 'planning', 'done'],
  spec_writing: ['spec_review'],
  spec_review: ['spec_approval', 'planning'],
  spec_approval: ['planning', 'spec_writing', 'implementing'],
  planning: ['implementing', 'spec_writing'],
  implementing: ['planning', 'spec_approval', 'spec_writing', 'merging'],
  merging: ['implementing', 'done'],
};
const enhEdges: Edges = {
  ...issueEdges,
  spec_approval: ['planning', 'spec_writing', 'implementing', 'documenting'],
  implementing: ['planning', 'spec_approval', 'spec_writing', 'documenting'],
  documenting: ['spec_approval', 'spec_writing', 'merging'],
};
const releaseEdges: Edges = {
  open: ['versioning'],
  versioning: ['building'],
  building: ['testing', 'versioning'],
  testing: ['release_approval', 'versioning'],
  release_approval: ['merging', 'versioning'],
  merging: ['versioning', 'deploying', 'done'],
  deploying: ['manual_step', 'done'],
  manual_step: ['deploying'],
};
const EDGES: Record<TicketType, Edges> = {
  new_dev: devEdges,
  issue: issueEdges,
  enhancement: enhEdges,
  release: releaseEdges,
  subtask: { open: ['implementing'], implementing: ['done'] },
  setup: { open: ['done'] },
};

const EVENT_SAMPLES: WorkflowEvent[] = [
  { type: 'question', mode: 'ask' },
  { type: 'question', mode: 'pause' },
  { type: 'answered' },
  { type: 'limit_reached', exhausted: false },
  { type: 'limit_reached', exhausted: true },
  { type: 'limit_resumed' },
  { type: 'run_failed', retriesLeft: true },
  { type: 'run_failed', retriesLeft: false },
  { type: 'server_interrupted', consecutive: 1 },
  { type: 'server_interrupted', consecutive: 3 },
  { type: 'step_limit' },
  { type: 'continue_steps' },
  { type: 'pause' },
  { type: 'resume' },
  { type: 'retry' },
  { type: 'cancel' },
  { type: 'cancel', resolution: 'replanned' },
  { type: 'cancel', resolution: 'parent_canceled' },
  { type: 'resource_pause' },
  { type: 'resource_resume' },
  { type: 'dependency_canceled' },
  { type: 'release_dependency' },
  { type: 'assign' },
  { type: 'analysis_result', verdict: 'change_needed' },
  { type: 'analysis_result', verdict: 'no_change' },
  { type: 'analysis_result', verdict: 'no_action' },
  { type: 'confirm_no_change' },
  { type: 'reanalyze' },
  { type: 'spec_written' },
  { type: 'review_done', approvalRequired: true },
  { type: 'review_done', approvalRequired: false },
  { type: 'spec_approve' },
  { type: 'spec_reject', note: 'x' },
  { type: 'plan_ready', confirmPlan: false },
  { type: 'plan_ready', confirmPlan: true },
  { type: 'plan_start' },
  { type: 'replan' },
  { type: 'children_done' },
  { type: 'children_all_canceled' },
  { type: 'spec_changed' },
  { type: 'request_changed' },
  { type: 'rewrite_spec' },
  { type: 'keep_spec' },
  { type: 'guide_done', docsUpdated: true },
  { type: 'guide_done', docsUpdated: false, notNeededReason: 'r' },
  { type: 'merge_check_failed' },
  { type: 'merge_done' },
  { type: 'push_failed' },
  { type: 'push_skip_complete' },
  { type: 'version_committed' },
  { type: 'build_done' },
  { type: 'test_passed' },
  { type: 'restart' },
  { type: 'release_approve' },
  { type: 'release_reject', note: 'x' },
  { type: 'manual_step_required' },
  { type: 'manual_step_complete' },
  { type: 'deploy_verified' },
  { type: 'subtask_done', verifyPassed: true, mergedToParent: true },
  { type: 'wizard_complete' },
  { type: 'wizard_cancel' },
];

describe('전수 검사(유형×상태×대기×사건×맥락) [FR-TKT-1~9·FR-WF-1·2]', () => {
  it('허용되는 모든 전이는 다이어그램 간선 안이고 waitingFor/holdReason이 일관된다', () => {
    const ctxs: WorkflowContext[] = [
      {},
      OKCTX,
      {
        ...OKCTX,
        approvalReturnStatus: 'implementing',
        mergeApplied: true,
        childActionWaiting: true,
        pendingQuestion: true,
        answerSaved: true,
      },
      {
        ...OKCTX,
        approvalReturnStatus: 'documenting',
        approvalTargetMatches: false,
        deployTarget: 'none',
        remoteNotReflected: true,
      },
    ];
    const waitings: [WaitingFor, HoldReason | null][] = [];
    for (const w of WAITING_FOR_VALUES) {
      if (w === 'action') for (const h of HOLD_REASONS) waitings.push([w, h]);
      else waitings.push([w, null]);
    }
    let accepted = 0;
    let total = 0;
    for (const type of TICKET_TYPES) {
      for (const status of TICKET_STATUSES) {
        for (const [w, h] of waitings) {
          const resolution =
            status === 'done' ? 'completed' : status === 'canceled' ? 'canceled' : null;
          const state = st(type, status, w, h, resolution);
          for (const ev of EVENT_SAMPLES) {
            for (const ctx of ctxs) {
              total++;
              const r = transition(state, ev, ctx);
              if (!r.ok) continue;
              accepted++;
              expect(isConsistentWaiting(r.next.waitingFor, r.next.holdReason)).toBe(true);
              expect(status === 'done' || status === 'canceled').toBe(false);
              if (r.next.status === 'canceled') {
                expect(CANCELABLE).toContain(r.next.status);
                expect(r.next.resolution).not.toBeNull();
                continue;
              }
              if (r.next.status !== status) {
                expect(
                  EDGES[type][status] ?? [],
                  `${type} ${status}→${r.next.status} by ${ev.type}`,
                ).toContain(r.next.status);
              }
              if (r.next.status === 'done') expect(r.next.resolution).not.toBeNull();
              else expect(r.next.resolution).toBeNull();
            }
          }
        }
      }
    }
    expect(total).toBeGreaterThan(100_000);
    expect(accepted).toBeGreaterThan(0);
  });

  it('취소는 종료 상태가 아닌 곳에서만, 칸반 열 규칙과 같다', () => {
    for (const type of TICKET_TYPES) {
      for (const status of TICKET_STATUSES) {
        const r = transition(st(type, status), { type: 'cancel' }, { remoteNotReflected: true });
        if (status === 'done' || status === 'canceled') expect(r.ok).toBe(false);
      }
    }
  });
});

describe('05 전이 ID 전수 [FR-TKT-1~9·FR-WF-1·2]', () => {
  it('spec 05의 모든 T-* 전이 ID를 1건 이상 시험했다', () => {
    const doc = readFileSync(
      fileURLToPath(new URL('../../../../spec/requirements/05-workflows.md', import.meta.url)),
      'utf8',
    );
    const ids = [...doc.matchAll(/^\| (T-[A-Z]+-\d+) \|/gm)].map((m) => m[1]!);
    expect(ids.length).toBe(88);
    const missing = ids.filter((id) => !covered.has(id));
    expect(missing).toEqual([]);
  });
});
