import {
  CURRENT_MILESTONE,
  isTerminalStatus,
  type Milestone,
  type TicketType,
} from '@devserver/shared';
import type { Db } from '../db/client.js';
import type { RepoDeps } from '../db/repos/deps.js';
import {
  appendTicketEvent,
  createComment,
  enqueueJob,
  expireApprovals,
  expireDecisionRequest,
  finishJob,
  findProjectBySlug,
  findTicketByKeyAnywhere,
  getActiveJobForTicket,
  getLatestDecisionRequest,
  getOpenDecisionRequest,
  getPendingApproval,
  getProject,
  getTicket,
  listDependents,
  listOpenSubtasks,
  markJobWaiting,
  retargetWaitingJob,
  resetJobCounters,
  resumeJob,
  updateTicket,
  type CommentRow,
  type JobRow,
  type ProjectRow,
  type TicketPatch,
  type TicketRow,
} from '../db/repos/index.js';
import type { AppEventInput, EventBus } from '../events/bus.js';
import type { Actor, WorkflowEvent } from './events.js';
import { svcError } from './errors.js';
import { transition } from './state-machine.js';
import type { TicketState, TransitionOk, TransitionRejected, WorkflowContext } from './types.js';

// 12 5~7절 서비스가 함께 쓰는 기반: 조회, 트랜잭션, 상태 머신 적용(전이 → DB 반영 → 부수 작업).
// 상태 머신(`transition`)은 순수 함수이고, 여기서 결과를 DB에 반영하고 `effects`를 실행한다(05 FR-WF-1).

export interface CoreOptions {
  repo: RepoDeps;
  bus: EventBus;
  /** 첨부 저장 루트 상위(`<dataRoot>`) */
  dataRoot: string;
  milestone?: Milestone;
}

/** 트랜잭션이 끝난 뒤에 발행할 이벤트 모음 */
export class Outbox {
  readonly items: AppEventInput[] = [];
  push(e: AppEventInput): void {
    this.items.push(e);
  }
}

export interface ApplyOptions {
  userId: string | null;
  outbox: Outbox;
  /** 실행하지 않을 부수 작업(예: "일시정지"는 실행 중 run을 끝까지 둔다) */
  skipEffects?: string[];
  /** `ticket_events`에 남길 전이 ID를 바꿔야 할 때 */
  ruleId?: string;
}

const ACTIVE_WAITING = ['answer', 'approval', 'action', 'limit', 'resource'] as const;

const AI_DEFAULT_PERSONA = {
  analyze: 'requirements_analyst',
  spec_plan: 'spec_writer',
  spec_doc: 'spec_writer',
  spec_cross_check: 'spec_writer',
  spec_optimize: 'spec_writer',
  impl_plan: 'architect',
  implement: 'impl_general',
  guide: 'tech_writer',
  claude_init: 'impl_general',
  import_claude_md: 'impl_general',
  failure_analysis: 'impl_general',
} as const;

type JobKind = JobRow['kind'];

/** 티켓이 지금(또는 곧) 실행해야 할 작업 종류. 큐 배정(Step 15)이 이 작업을 집어 간다. */
export function jobKindFor(row: Pick<TicketRow, 'status' | 'type'>): JobKind {
  switch (row.status) {
    case 'analyzing':
      return 'analyze';
    case 'spec_writing':
      return 'spec_plan';
    case 'spec_review':
      return 'spec_cross_check';
    case 'planning':
      return 'impl_plan';
    case 'implementing':
      return 'implement';
    case 'documenting':
      return 'guide';
    case 'versioning':
      return 'version';
    case 'building':
      return 'build';
    case 'testing':
      return 'test';
    case 'merging':
      return row.type === 'subtask' ? 'merge_sub' : 'merge';
    case 'deploying':
      return 'deploy';
    default:
      break;
  }
  // `open`: 첫 작업은 유형이 정한다.
  switch (row.type) {
    case 'setup':
      return 'claude_init';
    case 'issue':
    case 'enhancement':
      return 'analyze';
    case 'release':
      return 'version';
    case 'subtask':
      return 'implement';
    default:
      return 'spec_plan';
  }
}

const RESOURCE_BY_KIND: Partial<Record<JobKind, 'build' | 'other'>> = {
  build: 'build',
  test: 'build',
  merge: 'other',
  merge_sub: 'other',
  version: 'other',
  deploy: 'other',
};

export class TicketCore {
  readonly repo: RepoDeps;
  readonly bus: EventBus;
  readonly dataRoot: string;
  readonly milestone: Milestone;

  constructor(o: CoreOptions) {
    this.repo = o.repo;
    this.bus = o.bus;
    this.dataRoot = o.dataRoot;
    this.milestone = o.milestone ?? CURRENT_MILESTONE;
  }

  /** 한 트랜잭션으로 묶는다(중첩 저장소 호출은 savepoint가 된다). */
  tx<T>(fn: (r: RepoDeps) => T): T {
    return this.repo.db.transaction((tx) => fn({ ...this.repo, db: tx as unknown as Db }));
  }

  flush(outbox: Outbox): void {
    for (const e of outbox.items) this.bus.publish(e);
  }

  // ---- 조회 ----

  resolveProject(ref: string): ProjectRow {
    const p = getProject(this.repo, ref) ?? findProjectBySlug(this.repo, ref);
    if (!p || p.status === 'deleted' || (p.slugReleased === 1 && p.slug === ref)) {
      throw svcError('not_found', '프로젝트를 찾을 수 없습니다.');
    }
    return p;
  }

  resolveTicket(ref: string): TicketRow {
    const t = getTicket(this.repo, ref) ?? findTicketByKeyAnywhere(this.repo, ref);
    if (!t) throw svcError('not_found', '티켓을 찾을 수 없습니다.');
    const p = getProject(this.repo, t.projectId);
    if (!p || p.status === 'deleted') throw svcError('not_found', '티켓을 찾을 수 없습니다.');
    return t;
  }

  projectOf(t: Pick<TicketRow, 'projectId'>): ProjectRow {
    const p = getProject(this.repo, t.projectId);
    if (!p) throw svcError('not_found', '프로젝트를 찾을 수 없습니다.');
    return p;
  }

  /** `archived` 프로젝트에 대한 쓰기는 거부한다(12 1.3절). */
  assertWritable(p: ProjectRow): void {
    if (p.status === 'archived') {
      throw svcError('project_read_only', '보관된 프로젝트는 수정할 수 없습니다.');
    }
  }

  writableTicket(ref: string): { ticket: TicketRow; project: ProjectRow } {
    const ticket = this.resolveTicket(ref);
    const project = this.projectOf(ticket);
    this.assertWritable(project);
    return { ticket, project };
  }

  stateOf(t: TicketRow): TicketState {
    return {
      type: t.type,
      status: t.status,
      waitingFor: t.waitingFor,
      holdReason: t.holdReason,
      resolution: t.resolution,
    };
  }

  /** 전이 조건 판정에 쓰는 사실을 DB에서 모은다(상태 머신은 순수 함수다). */
  buildContext(r: RepoDeps, t: TicketRow): WorkflowContext {
    const latest = getLatestDecisionRequest(r, t.id);
    const job = getActiveJobForTicket(r, t.id);
    const kids = listOpenSubtasks(r, t.id);
    return {
      milestone: this.milestone,
      pendingQuestion: getOpenDecisionRequest(r, t.id) !== undefined,
      answerSaved: latest?.state === 'answered' && t.holdReason === 'question_paused',
      noActiveRuns: job?.state !== 'running' && kids.every((k) => !isRunning(r, k.id)),
      childActionWaiting: kids.some((k) => k.waitingFor === 'action'),
      hasPendingApproval: getPendingApproval(r, t.id) !== undefined,
      autoFixCount: t.autoFixCount,
      // Git·배포 단계(Step 18~)가 채우기 전까지는 "해당 없음"(안전한 쪽이 아니라 사용자를 막지 않는 쪽).
      mergeApplied: false,
    };
  }

  // ---- 코멘트·이력 ----

  systemComment(
    r: RepoDeps,
    ticketId: string,
    body: string,
    kind: CommentRow['kind'] = 'note',
    meta?: unknown,
  ): CommentRow {
    return createComment(r, { ticketId, author: 'system', kind, body, source: 'server', meta })
      .comment;
  }

  // ---- 상태 머신 적용 ----

  /**
   * 사건을 전이표로 판정해 DB에 반영하고 부수 작업을 실행한다. 거부되면 `ServiceError`.
   * 반드시 트랜잭션 안에서 부른다.
   */
  applyTransition(
    r: RepoDeps,
    row: TicketRow,
    event: WorkflowEvent,
    ctx: WorkflowContext,
    o: ApplyOptions,
  ): { row: TicketRow; result: TransitionOk } {
    const result = transition(this.stateOf(row), event, ctx);
    if (!result.ok) throw mapRejection(result);
    const now = r.clock.now();
    const n = result.next;
    const waiting = (ACTIVE_WAITING as readonly string[]).includes(n.waitingFor);
    const changedWaiting = n.waitingFor !== row.waitingFor || n.holdReason !== row.holdReason;
    const patch: TicketPatch = {
      status: n.status,
      waitingFor: n.waitingFor,
      holdReason: n.holdReason,
      resolution: n.resolution,
      waitingSinceAt: waiting ? (changedWaiting ? now : (row.waitingSinceAt ?? now)) : null,
    };
    if (isTerminalStatus(n.status)) patch.completedAt = now;
    let updated = updateTicket(r, row.id, patch);
    appendTicketEvent(r, {
      ticketId: row.id,
      kind: result.statusChanged ? 'transition' : 'waiting',
      actor: result.actor,
      event: o.ruleId ?? result.ruleId,
      fromValue: stateText(this.stateOf(row)),
      toValue: stateText(n),
      userId: result.actor === 'human' ? o.userId : null,
    });
    for (const eff of result.effects) {
      if (o.skipEffects?.includes(eff.kind)) continue;
      updated = this.runEffect(r, updated, eff, o);
    }
    o.outbox.push({
      type: 'ticket.updated',
      projectId: updated.projectId,
      ticketId: updated.id,
      data: {
        status: updated.status,
        waitingFor: updated.waitingFor,
        holdReason: updated.holdReason,
      },
    });
    if (n.status === 'canceled') this.releaseDependents(r, updated, o);
    return { row: updated, result };
  }

  private runEffect(
    r: RepoDeps,
    row: TicketRow,
    eff: TransitionOk['effects'][number],
    o: ApplyOptions,
  ): TicketRow {
    switch (eff.kind) {
      case 'enqueue':
        this.ensureJob(r, row);
        return row;
      case 'stop_processes': {
        const job = getActiveJobForTicket(r, row.id);
        if (job?.state === 'queued') markJobWaiting(r, job.id, 'action');
        // ERR-LIM-4: 한도 대기 중 일시정지면 해제 시각이 되어도 재개하지 않는다
        if (job?.state === 'waiting' && job.waitReason === 'limit') {
          retargetWaitingJob(r, job.id, 'action');
        }
        if (job?.state === 'running') {
          o.outbox.push({
            type: 'job.stop_requested',
            projectId: row.projectId,
            ticketId: row.id,
            data: { jobId: job.id },
          });
        }
        return row;
      }
      case 'remove_jobs': {
        const job = getActiveJobForTicket(r, row.id);
        if (job) {
          if (job.state === 'running') {
            o.outbox.push({
              type: 'job.stop_requested',
              projectId: row.projectId,
              ticketId: row.id,
              data: { jobId: job.id },
            });
          }
          finishJob(r, job.id, 'canceled');
        }
        return row;
      }
      case 'expire_questions': {
        const q = getOpenDecisionRequest(r, row.id);
        if (q) expireDecisionRequest(r, q.id);
        return row;
      }
      case 'expire_approval':
        expireApprovals(r, row.id, '대상이 바뀌거나 티켓이 종료되어 만료');
        return row;
      case 'mark_rejected':
        return updateTicket(r, row.id, { specRejected: 1 });
      case 'reset_step_count':
        return updateTicket(r, row.id, { stepsSinceConfirm: 0 });
      case 'reset_retry_count':
        resetJobCounters(r, row.id, { retry: true });
        return row;
      case 'reset_limit_wait_count':
        resetJobCounters(r, row.id, { limitWait: true });
        return row;
      case 'cancel_children':
        for (const k of listOpenSubtasks(r, row.id)) {
          this.applyTransition(
            r,
            k,
            { type: 'cancel', resolution: 'parent_canceled' },
            this.buildContext(r, k),
            o,
          );
        }
        return row;
      case 'comment': {
        const code = String(eff.detail?.code ?? '');
        const text = EFFECT_COMMENT[code];
        if (text) {
          this.systemComment(
            r,
            row.id,
            text,
            eff.detail?.commentKind === 'error' ? 'error' : 'note',
          );
        }
        return row;
      }
      default:
        // 알림·재시도·한도 대기 예약·브랜치 보존 등은 큐·엔진·알림 단계가 구독해 처리한다.
        o.outbox.push({
          type: 'ticket.effect',
          projectId: row.projectId,
          ticketId: row.id,
          data: { kind: eff.kind, ...(eff.detail ?? {}) },
        });
        return row;
    }
  }

  /** 같은 티켓에 대기·실행 중 작업이 있으면 재개하고, 없으면 지금 상태에 맞는 작업을 등록한다. */
  ensureJob(r: RepoDeps, row: TicketRow): JobRow | undefined {
    const job = getActiveJobForTicket(r, row.id);
    if (job) {
      if (job.state === 'waiting') resumeJob(r, job.id);
      return getActiveJobForTicket(r, row.id);
    }
    return this.registerJob(r, row);
  }

  registerJob(r: RepoDeps, row: TicketRow): JobRow {
    const kind = jobKindFor(row);
    const resource = RESOURCE_BY_KIND[kind] ?? 'ai';
    const persona =
      resource === 'ai'
        ? (row.persona ??
          (AI_DEFAULT_PERSONA as Record<string, TicketRow['persona']>)[kind] ??
          'impl_general')
        : null;
    return enqueueJob(r, { projectId: row.projectId, ticketId: row.id, kind, resource, persona });
  }

  /** 선행 티켓이 취소되면 그것을 기다리던 후행 티켓을 `action`/`dependency_canceled`로 바꾼다(ERR-DEL-3). */
  private releaseDependents(r: RepoDeps, canceled: TicketRow, o: ApplyOptions): void {
    for (const d of listDependents(r, canceled.id)) {
      if (isTerminalStatus(d.status) || d.status !== 'open' || d.waitingFor !== 'none') continue;
      this.applyTransition(r, d, { type: 'dependency_canceled' }, this.buildContext(r, d), o);
      this.systemComment(r, d.id, `선행 ${canceled.key}이(가) 취소되었습니다.`);
    }
  }
}

const EFFECT_COMMENT: Record<string, string> = {
  spec_rejected: 'spec이 반려되어 다시 작성합니다. 반려 사유는 다음 run의 프롬프트에 포함됩니다.',
  release_rejected: '릴리즈 승인이 반려되었습니다. 입력을 확인하고 "다시 시작"하세요.',
  approval_skipped: '설정에 따라 승인 요청을 생략하고 계획 단계로 넘어갑니다.',
  failed: '작업이 실패했습니다. 로그를 확인한 뒤 "재시도" 또는 "취소"하세요.',
  push_failed: '원격 저장소 push에 실패했습니다. 인증·네트워크를 확인한 뒤 "재시도"하세요.',
  release_target_changed: '대상이 변경되어 승인 요청을 만료했습니다.',
};

export function stateText(s: TicketState): string {
  return `${s.status}/${s.waitingFor}/${s.holdReason ?? '-'}`;
}

function isRunning(r: RepoDeps, ticketId: string): boolean {
  return getActiveJobForTicket(r, ticketId)?.state === 'running';
}

/** 전이 거부 → 12 5.3절 오류 코드 */
export function mapRejection(res: TransitionRejected): ReturnType<typeof svcError> {
  if (res.code === 'terminal') return svcError('ticket_closed', '완료·취소된 티켓입니다.');
  if (res.code === 'guard') {
    switch (res.guard) {
      case 'answer_not_saved':
        return svcError('answer_required', '답변을 먼저 저장해야 재개할 수 있습니다.');
      case 'merge_applied':
        return svcError('merge_applied', '머지가 이미 반영되어 취소할 수 없습니다.');
      case 'upload_running':
        return svcError('deploy_uploading', '업로드가 끝난 뒤에 처리할 수 있습니다.');
      case 'remote_reflected':
        return svcError('remote_state_unknown', '원격 반영 여부를 확인한 뒤 처리하세요.');
      default:
        break;
    }
  }
  return svcError('action_not_allowed', res.message);
}

export type { Actor, TicketType };
