import {
  type Persona,
  IMMUTABLE_TICKET_FIELDS,
  KANBAN_COLUMNS,
  SUBTASK_PERSONAS,
  TICKET_ACTIONS,
  TICKET_LIMITS,
  isTerminalStatus,
  type AddSubtaskRequest,
  type CreateTicketRequest,
  type TicketAction,
  type TicketMeetingSource,
  type TicketListQuery,
  type UpdateTicketRequest,
} from '@devserver/shared';
import type { GitCli } from '../adapters/git/index.js';
import { validateLayerPatch } from '../config/schema.js';
import type { RepoDeps } from '../db/repos/deps.js';
import {
  addRelation,
  appendTicketEvent,
  countDependencies,
  countSubtasks,
  countTicketsFiltered,
  createAttachment,
  createComment,
  createTicket,
  findDependencyPath,
  getActiveJobForTicket,
  getLabels,
  hasApproved,
  listByStatuses,
  listDependencies,
  listLabelsInProject,
  listPlansWithItems,
  listOpenSubtasks,
  listSubtasks,
  listTicketEvents,
  maxPlanOrder,
  queryTickets,
  removeRelation,
  setLabels,
  setSetting,
  sortValueOf,
  updateTicket,
  getTicketBranch,
  getTicketMeetingSource,
  type TicketFilter,
  type TicketPatch,
  type TicketRow,
  setQueuedJobPersona,
} from '../db/repos/index.js';
import { roleChangeComment } from '../engine/persona/index.js';
import { AttachmentStore, type IncomingFile } from './attachment-store.js';
import {
  ticketExtras,
  ticketSummaries,
  type ExplainJob,
  type TicketDetailExtras,
  type TicketSummaryDto,
} from './dto.js';
import { svcError } from './errors.js';
import type { WorkflowEvent } from './events.js';
import { checkTicketCreation } from './state-machine.js';
import { Outbox, TicketCore, mapRejection, type CoreOptions } from './ticket-core.js';
import { transition } from './state-machine.js';

// 04 2~3절·12 5절: 티켓 생성·조회·변경·관계·하위 티켓·동작(run 제어).
// 상태는 이 서비스가 직접 쓰지 않고 항상 `TicketCore.applyTransition`(전이표)을 거친다.

export type TicketDetail = TicketSummaryDto &
  TicketDetailExtras & {
    description: string;
    resolution: TicketRow['resolution'];
    stopAfterPlan: boolean;
    alwaysApproveSpec: boolean;
    specVerdict: TicketRow['specVerdict'];
    specRejected: boolean;
    requestChangedAt: number | null;
    revertOfSha: string | null;
    createdBy: string | null;
    changeFiles: string[] | null;
    pause: null;
    incident: null;
    /** 미팅 action item 확정으로 만든 티켓의 출처(04 2.7절). 그 밖의 티켓은 null */
    meeting: TicketMeetingSource | null;
    allowedActions: TicketAction[];
  };

const REQUEST_TYPES: readonly string[] = ['new_dev', 'issue', 'enhancement', 'release'];
const PARENT_TYPES: readonly string[] = ['new_dev', 'issue', 'enhancement'];

/** 액션 → 상태 머신 사건 */
function actionEvent(action: TicketAction, comment?: string): WorkflowEvent {
  switch (action) {
    case 'pause':
    case 'stop':
      return { type: 'pause' };
    case 'resume':
      return { type: 'resume' };
    case 'retry':
      return { type: 'retry' };
    case 'continue':
      return { type: 'continue_steps' };
    case 'start_implementation':
      return { type: 'plan_start' };
    case 'replan':
      return { type: 'replan' };
    case 'keep_spec':
      return { type: 'keep_spec' };
    case 'rewrite_spec':
      return { type: 'rewrite_spec' };
    case 'complete_no_change':
      return { type: 'confirm_no_change' };
    case 'reanalyze':
      return comment ? { type: 'reanalyze', note: comment } : { type: 'reanalyze' };
    case 'restart_release':
      return { type: 'restart' };
    case 'complete_without_push':
      return { type: 'push_skip_complete' };
    case 'cancel':
      return { type: 'cancel' };
  }
}

const ACTION_LABEL: Record<TicketAction, string> = {
  pause: '일시정지',
  stop: '중지',
  resume: '재개',
  retry: '재시도',
  continue: '계속',
  start_implementation: '구현 시작',
  replan: '재계획',
  keep_spec: '기존 spec으로 계속',
  rewrite_spec: 'spec 다시 작성',
  complete_no_change: '변경 없이 완료',
  reanalyze: '다시 분석',
  restart_release: '다시 시작',
  complete_without_push: 'push 없이 완료',
  cancel: '취소',
};

export interface CreateTicketResult {
  ticket: TicketDetail;
  /** 첨부 파일을 저장했다면 그 수 */
  attachmentCount: number;
}

export class TicketService {
  readonly core: TicketCore;
  readonly store: AttachmentStore;

  private readonly git: GitCli | undefined;

  private readonly explainJob: ExplainJob | undefined;

  constructor(o: CoreOptions & { git?: GitCli; explainJob?: ExplainJob }) {
    this.git = o.git;
    this.explainJob = o.explainJob;
    this.core = new TicketCore(o);
    this.store = new AttachmentStore(o.dataRoot, () => this.core.repo.ids.next());
  }

  private get repo(): RepoDeps {
    return this.core.repo;
  }

  // ---------------- 조회 ----------------

  detail(ref: string): TicketDetail {
    return this.detailOf(this.core.resolveTicket(ref));
  }

  detailOf(t: TicketRow): TicketDetail {
    const r = this.repo;
    const [summary] = ticketSummaries(r, [t]);
    const kids = t.type === 'subtask' ? [] : listOpenSubtasks(r, t.id);
    const extras = ticketExtras(
      r,
      t,
      kids.some((k) => k.waitingFor === 'action'),
      this.explainJob,
    );
    return {
      ...summary!,
      ...extras,
      description: t.description,
      resolution: t.resolution,
      stopAfterPlan: t.stopAfterPlan === 1,
      alwaysApproveSpec: t.alwaysApproveSpec === 1,
      specVerdict: t.specVerdict,
      specRejected: t.specRejected === 1,
      requestChangedAt: t.requestChangedAt,
      revertOfSha: t.revertOfSha,
      createdBy: t.createdBy,
      changeFiles: t.changeFilesJson ? (JSON.parse(t.changeFilesJson) as string[]) : null,
      pause: null,
      incident: null,
      meeting: getTicketMeetingSource(r, t.id) ?? null,
      allowedActions: this.allowedActions(t),
    };
  }

  /** 지금 상태에서 누를 수 있는 버튼(5.3절). 화면은 이 목록만 활성화한다. */
  allowedActions(t: TicketRow): TicketAction[] {
    if (isTerminalStatus(t.status)) return [];
    const project = this.core.projectOf(t);
    if (project.status === 'archived') return [];
    const ctx = this.core.buildContext(this.repo, t);
    const job = getActiveJobForTicket(this.repo, t.id);
    return TICKET_ACTIONS.filter((a) => {
      if (a === 'stop' && !job) return false;
      if (a === 'replan' && job?.state === 'running') return false;
      if (a === 'cancel' && t.type === 'setup') return false;
      if (a === 'pause' && t.waitingFor === 'action' && t.holdReason !== 'manual_step')
        return false;
      return transition(this.core.stateOf(t), actionEvent(a), ctx).ok;
    });
  }

  list(
    q: TicketListQuery,
    page: { limit: number; cursor?: { sort: string | number; id: string } },
  ) {
    const filter = filterOf(q);
    const rows = queryTickets(this.repo, {
      filter,
      sort: q.sort,
      order: q.order,
      limit: page.limit,
      ...(page.cursor ? { cursor: page.cursor } : {}),
    });
    return {
      rows,
      sortValue: (row: TicketRow) => sortValueOf(row, q.sort),
      summaries: (rs: TicketRow[]) => ticketSummaries(this.repo, rs),
      totalCount: countTicketsFiltered(this.repo, filter),
    };
  }

  board(q: TicketListQuery) {
    const filter: TicketFilter = {
      ...filterOf(q),
      terminalSince: this.repo.clock.now() - 14 * 24 * 60 * 60 * 1000,
    };
    return KANBAN_COLUMNS.map((c) => ({
      column: c.id,
      statuses: [...c.statuses],
      items: ticketSummaries(this.repo, listByStatuses(this.repo, c.statuses, filter, 200)),
    }));
  }

  history(ref: string) {
    const t = this.core.resolveTicket(ref);
    return listTicketEvents(this.repo, t.id).map((e) => ({
      id: e.id,
      kind: e.kind,
      actor: e.actor,
      event: e.event,
      fromValue: e.fromValue,
      toValue: e.toValue,
      userId: e.userId,
      runId: e.runId,
      createdAt: e.createdAt,
    }));
  }

  plans(ref: string, kind: 'impl' | 'spec') {
    const t = this.core.resolveTicket(ref);
    return listPlansWithItems(this.repo, t.id, kind);
  }

  subtasks(ref: string): TicketSummaryDto[] {
    const t = this.core.resolveTicket(ref);
    return ticketSummaries(this.repo, listSubtasks(this.repo, t.id));
  }

  labels(projectId: string): string[] {
    return listLabelsInProject(this.repo, this.core.resolveProject(projectId).id);
  }

  // ---------------- 생성 ----------------

  create(
    projectRef: string,
    input: CreateTicketRequest,
    userId: string,
    files: IncomingFile[] = [],
    /** 생성 트랜잭션 안에서 실행할 후처리(예: 미팅 항목 연결). 던지면 티켓 생성도 함께 되돌린다. */
    afterCreate?: (r: RepoDeps, t: TicketRow) => void,
  ): TicketDetail {
    const project = this.core.resolveProject(projectRef);
    this.core.assertWritable(project);
    if (project.status !== 'active') {
      throw svcError('project_not_active', '활성 프로젝트에서만 티켓을 만들 수 있습니다.');
    }
    if (input.type === 'release') {
      throw svcError(
        'unsupported_ticket_type',
        '릴리즈 티켓은 릴리즈 입력(9.2절)이 필요한 별도 경로로 만듭니다.',
      );
    }
    const chk = checkTicketCreation({ type: input.type, origin: 'admin' }, this.core.milestone);
    if (!chk.ok) throw svcError('unsupported_ticket_type', chk.message);
    const labels = [...new Set(input.labels)];
    let settings: Record<string, unknown> = {};
    if (input.settings && Object.keys(input.settings).length > 0) {
      const v = validateLayerPatch('ticket', input.settings);
      if (!v.ok) {
        throw svcError('validation_failed', '티켓 설정이 올바르지 않습니다.', {
          details: v.issues.map((i) => ({ path: `settings.${i.key}`, message: i.message })),
        });
      }
      settings = v.set;
    }
    const deps = this.resolveRefs(project.id, input.dependsOn, 'dependsOn');
    for (const d of deps) {
      if (!REQUEST_TYPES.includes(d.type) || d.parentId !== null) {
        throw svcError('dependency_invalid', '요청 티켓은 요청 티켓에만 의존할 수 있습니다.', {
          details: [{ path: 'dependsOn', message: `${d.key}은(는) 요청 티켓이 아닙니다.` }],
        });
      }
      if (d.status === 'canceled') {
        throw svcError('dependency_invalid', '취소된 티켓에는 의존할 수 없습니다.', {
          details: [{ path: 'dependsOn', message: `${d.key}은(는) 취소되었습니다.` }],
        });
      }
    }
    const rels = this.resolveRefs(project.id, input.relates, 'relates');
    this.store.validate(files);
    const saved = files.length > 0 ? this.store.save(project.slug, files) : [];
    const outbox = new Outbox();
    try {
      const row = this.core.tx((r) => {
        let t = createTicket(r, {
          projectId: project.id,
          type: input.type,
          title: input.title,
          description: input.description,
          priority: input.priority,
          origin: 'admin',
          createdBy: userId,
        });
        if (input.stopAfterPlan || input.alwaysApproveSpec) {
          t = updateTicket(r, t.id, {
            stopAfterPlan: input.stopAfterPlan ? 1 : 0,
            alwaysApproveSpec: input.alwaysApproveSpec ? 1 : 0,
          });
        }
        if (labels.length > 0) setLabels(r, t.id, labels);
        for (const d of deps) addRelation(r, t.id, d.id, 'depends_on');
        for (const x of rels) addRelation(r, t.id, x.id, 'relates');
        for (const [k, v] of Object.entries(settings)) {
          setSetting(r, { scope: 'ticket', ticketId: t.id }, k, v, userId);
        }
        for (const s of saved) createAttachment(r, { ticketId: t.id, ...s });
        this.core.systemComment(r, t.id, `${t.key} 티켓이 생성되었습니다.`, 'note', {
          event: 'created',
        });
        appendTicketEvent(r, {
          ticketId: t.id,
          kind: 'transition',
          actor: 'human',
          event: 'create',
          toValue: 'open/none/-',
          userId,
        });
        afterCreate?.(r, t);
        this.core.registerJob(r, t);
        return t;
      });
      outbox.push({
        type: 'ticket.created',
        projectId: project.id,
        ticketId: row.id,
        data: { key: row.key },
      });
      this.core.flush(outbox);
      return this.detailOf(row);
    } catch (e) {
      this.store.remove(saved.map((s) => s.storedPath));
      throw e;
    }
  }

  /** 12 8.3절 `GET /tickets/{ticket}/branch`: 브랜치·머지·PR 기록 */
  branchInfo(ref: string): Record<string, unknown> {
    const t = this.core.resolveTicket(ref);
    let b = getTicketBranch(this.repo, t.id);
    // 19 4절: 새 하위 티켓은 자기 브랜치가 없고 메인 티켓의 브랜치(worktree)에서 작업한다 → 메인 브랜치 정보를 돌려준다.
    const sharedWithParent = !b && t.type === 'subtask' && t.parentId !== null;
    if (sharedWithParent) b = getTicketBranch(this.repo, t.parentId as string);
    if (!b) throw svcError('not_found', '브랜치 기록이 없습니다.');
    return {
      sharedWithParent,
      branchName: b.branchName,
      state: b.state,
      baseCommit: b.baseCommit,
      headCommit: b.headCommit,
      mergeCommitSha: b.mergeCommitSha,
      pushedAt: b.pushedAt,
      prNumber: b.prNumber,
      prUrl: null,
      worktreePath: b.worktreePath,
      uncommittedFiles: [],
      unmergedCommitCount: 0,
      unmergedFiles: [],
    };
  }

  /**
   * 09 8절·12 8.3절 "변경 되돌리기": `done`인 개발 티켓의 머지 commit `M`을 되돌리는 `issue` 티켓을 만들고
   * 원래 티켓과 `relates`로 연결한다. 이 티켓은 이슈 흐름을 그대로 거치며 첫 하위 항목에서 서버가 `git revert`를 적용한다.
   */
  async revertTicket(
    ref: string,
    input: { mergeCommitSha: string; reason: string; priority?: CreateTicketRequest['priority'] },
    userId: string,
  ): Promise<TicketDetail> {
    const orig = this.core.resolveTicket(ref);
    const project = this.core.resolveProject(orig.projectId);
    this.core.assertWritable(project);
    if (!['new_dev', 'issue', 'enhancement'].includes(orig.type)) {
      throw svcError('state_conflict', '개발 티켓만 되돌릴 수 있습니다.');
    }
    if (orig.status !== 'done') {
      throw svcError('ticket_not_done', '완료(done)된 티켓만 되돌릴 수 있습니다.');
    }
    const branch = getTicketBranch(this.repo, orig.id);
    if (!branch?.mergeCommitSha) {
      throw svcError('not_merged', '기본 브랜치에 머지된 기록이 없는 티켓입니다.');
    }
    if (branch.mergeCommitSha !== input.mergeCommitSha) {
      throw svcError('stale_target', '머지 commit이 바뀌었습니다. 새로 고친 뒤 다시 시도하세요.', {
        details: [{ path: 'mergeCommitSha', message: `현재 ${branch.mergeCommitSha}` }],
      });
    }
    let files: string[] = [];
    if (this.git) {
      const r = await this.git.run(
        project.folderPath,
        ['diff', '--name-only', `${branch.mergeCommitSha}^1`, branch.mergeCommitSha],
        { allowFailure: true },
      );
      files = r.stdout.split('\n').filter(Boolean);
    }
    const description = [
      `${orig.key}(${orig.title})의 변경을 되돌린다.`,
      '',
      `- 머지 commit: ${branch.mergeCommitSha}`,
      `- 변경 파일(${files.length}개): ${files.length > 0 ? files.slice(0, 50).join(', ') : '알 수 없음'}`,
      '',
      '## 되돌리는 이유',
      input.reason,
    ].join('\n');
    const outbox = new Outbox();
    const row = this.core.tx((r) => {
      const t = updateTicket(
        r,
        createTicket(r, {
          projectId: project.id,
          type: 'issue',
          title: `되돌리기: ${orig.title}`.slice(0, TICKET_LIMITS.titleMax),
          description,
          priority: input.priority ?? orig.priority,
          origin: 'admin',
          createdBy: userId,
        }).id,
        { revertOfSha: branch.mergeCommitSha },
      );
      addRelation(r, t.id, orig.id, 'relates');
      this.core.systemComment(r, t.id, `${t.key} 티켓이 생성되었습니다.`, 'note', {
        event: 'created',
      });
      appendTicketEvent(r, {
        ticketId: t.id,
        kind: 'transition',
        actor: 'human',
        event: 'create',
        toValue: 'open/none/-',
        userId,
      });
      this.core.registerJob(r, t);
      return t;
    });
    outbox.push({
      type: 'ticket.created',
      projectId: project.id,
      ticketId: row.id,
      data: { key: row.key },
    });
    this.core.flush(outbox);
    return this.detailOf(row);
  }

  /** 같은 프로젝트의 티켓 참조(ID·키) 목록을 해석한다. 못 찾거나 다른 프로젝트면 `dependency_invalid`. */
  private resolveRefs(projectId: string, refs: string[], field: string): TicketRow[] {
    const out: TicketRow[] = [];
    for (const ref of new Set(refs)) {
      let t: TicketRow | undefined;
      try {
        t = this.core.resolveTicket(ref);
      } catch {
        t = undefined;
      }
      if (!t || t.projectId !== projectId) {
        throw svcError('dependency_invalid', '같은 프로젝트의 티켓만 연결할 수 있습니다.', {
          details: [{ path: field, message: `${ref}을(를) 찾을 수 없습니다.` }],
        });
      }
      out.push(t);
    }
    if (field === 'dependsOn' && out.length > TICKET_LIMITS.dependsOnMax) {
      throw svcError(
        'dependency_limit',
        `의존은 티켓당 ${TICKET_LIMITS.dependsOnMax}개까지입니다.`,
      );
    }
    return out;
  }

  // ---------------- 변경 ----------------

  /** 본문에 변경할 수 없는 필드가 있으면 `immutable_field`. */
  assertNoImmutable(body: unknown): void {
    if (body === null || typeof body !== 'object') return;
    const bad = IMMUTABLE_TICKET_FIELDS.filter((k) => k in (body as Record<string, unknown>));
    if (bad.length > 0) {
      throw svcError('immutable_field', '변경할 수 없는 필드입니다.', {
        details: bad.map((k) => ({
          path: k,
          message: '유형·티켓키·소속 프로젝트·상태는 바꿀 수 없습니다.',
        })),
      });
    }
  }

  update(
    ref: string,
    patch: UpdateTicketRequest,
    ifMatch: (current: TicketRow) => void,
    userId: string,
  ): { ticket: TicketDetail; appliesFromNextRun: boolean } {
    const { ticket } = this.core.writableTicket(ref);
    ifMatch(ticket);
    if (isTerminalStatus(ticket.status)) {
      throw svcError('ticket_closed', '완료·취소된 티켓은 수정할 수 없습니다.');
    }
    const d: TicketPatch = {};
    const changes: { field: string; from: string; to: string }[] = [];
    const short = (s: string): string => (s.length > 200 ? `${s.slice(0, 200)}…` : s);
    const outbox = new Outbox();

    if (patch.title !== undefined && patch.title !== ticket.title) {
      if (ticket.type === 'subtask' && patch.title.length > TICKET_LIMITS.subtaskTitleMax) {
        throw svcError('validation_failed', '하위 티켓 제목은 80자까지입니다.', {
          details: [{ path: 'title', message: '1~80자' }],
        });
      }
      if (ticket.type === 'subtask') this.assertSubtaskNotStarted(ticket);
      d.title = patch.title;
      changes.push({ field: 'title', from: short(ticket.title), to: short(patch.title) });
    }
    if (patch.description !== undefined && patch.description !== ticket.description) {
      if (ticket.type === 'subtask') this.assertSubtaskNotStarted(ticket);
      if (['merging', 'deploying', 'manual_step'].includes(ticket.status)) {
        throw svcError('locked_after_merge', '머지가 시작된 뒤에는 설명을 바꿀 수 없습니다.');
      }
      d.description = patch.description;
      changes.push({
        field: 'description',
        from: `${ticket.description.length}자`,
        to: `${patch.description.length}자`,
      });
      // 05 9.4절: 승인된 spec이 있는 요청 티켓의 설명 변경은 run이 끝난 뒤 `request_changed`로 처리한다.
      if (
        PARENT_TYPES.includes(ticket.type) &&
        ticket.status !== 'open' &&
        hasApproved(this.repo, ticket.id, 'spec')
      ) {
        d.requestChangedAt = this.repo.clock.now();
      }
    }
    if (patch.priority !== undefined && patch.priority !== ticket.priority) {
      d.priority = patch.priority;
      changes.push({ field: 'priority', from: ticket.priority, to: patch.priority });
    }
    if (
      patch.stopAfterPlan !== undefined &&
      (patch.stopAfterPlan ? 1 : 0) !== ticket.stopAfterPlan
    ) {
      d.stopAfterPlan = patch.stopAfterPlan ? 1 : 0;
      changes.push({
        field: 'stopAfterPlan',
        from: String(ticket.stopAfterPlan),
        to: String(d.stopAfterPlan),
      });
    }
    if (
      patch.alwaysApproveSpec !== undefined &&
      (patch.alwaysApproveSpec ? 1 : 0) !== ticket.alwaysApproveSpec
    ) {
      d.alwaysApproveSpec = patch.alwaysApproveSpec ? 1 : 0;
      changes.push({
        field: 'alwaysApproveSpec',
        from: String(ticket.alwaysApproveSpec),
        to: String(d.alwaysApproveSpec),
      });
    }
    if (patch.persona !== undefined || patch.changeFiles !== undefined) {
      if (ticket.type !== 'subtask') {
        throw svcError('invalid_ticket_type', '하위 티켓에만 쓸 수 있는 필드입니다.');
      }
    }
    if (patch.persona !== undefined && patch.persona !== ticket.persona) {
      if (!(SUBTASK_PERSONAS as readonly string[]).includes(patch.persona)) {
        throw svcError('validation_failed', '하위 티켓에 배정할 수 없는 역할입니다.', {
          details: [{ path: 'persona', message: SUBTASK_PERSONAS.join(', ') }],
        });
      }
      d.persona = patch.persona as TicketRow['persona'];
      changes.push({ field: 'persona', from: ticket.persona ?? '-', to: patch.persona });
    }
    if (patch.changeFiles !== undefined) {
      this.assertSubtaskNotStarted(ticket);
      d.changeFilesJson = patch.changeFiles === null ? null : JSON.stringify(patch.changeFiles);
      changes.push({
        field: 'changeFiles',
        from: ticket.changeFilesJson ?? 'null',
        to: d.changeFilesJson ?? 'null',
      });
    }
    const labelsChanged =
      patch.labels !== undefined &&
      JSON.stringify([...new Set(patch.labels)].sort()) !==
        JSON.stringify(getLabels(this.repo, ticket.id));
    if (labelsChanged) {
      changes.push({
        field: 'labels',
        from: getLabels(this.repo, ticket.id).join(','),
        to: [...new Set(patch.labels)].sort().join(','),
      });
    }

    const running = getActiveJobForTicket(this.repo, ticket.id)?.state === 'running';
    const row =
      changes.length === 0
        ? ticket
        : this.core.tx((r) => {
            const t = Object.keys(d).length > 0 ? updateTicket(r, ticket.id, d) : ticket;
            if (labelsChanged) setLabels(r, ticket.id, patch.labels!);
            const touched =
              labelsChanged && Object.keys(d).length === 0 ? updateTicket(r, ticket.id, {}) : t;
            if (d.persona !== undefined) {
              setQueuedJobPersona(r, ticket.id, d.persona);
              this.core.systemComment(
                r,
                ticket.id,
                roleChangeComment(ticket.persona as Persona | null, d.persona as Persona),
                'note',
              );
            }
            for (const c of changes) {
              appendTicketEvent(r, {
                ticketId: ticket.id,
                kind: 'field',
                actor: 'human',
                event: c.field,
                fromValue: c.from,
                toValue: c.to,
                userId,
              });
            }
            return touched;
          });
    if (changes.length > 0) {
      outbox.push({
        type: 'ticket.updated',
        projectId: row.projectId,
        ticketId: row.id,
        data: { fields: changes.map((c) => c.field) },
      });
      this.core.flush(outbox);
    }
    const applies =
      running &&
      changes.some((c) => ['title', 'description', 'persona', 'changeFiles'].includes(c.field));
    return { ticket: this.detailOf(row), appliesFromNextRun: applies };
  }

  private assertSubtaskNotStarted(t: TicketRow): void {
    if (t.type === 'subtask' && t.status !== 'open') {
      throw svcError('subtask_started', '이미 착수한 하위 티켓은 바꿀 수 없습니다.');
    }
  }

  // ---------------- 관계 ----------------

  addRelation(
    ref: string,
    kind: 'depends_on' | 'relates',
    targetRef: string,
    userId: string,
  ): TicketDetail {
    const { ticket } = this.core.writableTicket(ref);
    if (isTerminalStatus(ticket.status)) {
      throw svcError('ticket_closed', '완료·취소된 티켓에는 관계를 추가할 수 없습니다.');
    }
    const [target] = this.resolveRefs(
      ticket.projectId,
      [targetRef],
      kind === 'depends_on' ? 'dependsOn' : 'relates',
    );
    if (!target || target.id === ticket.id) {
      throw svcError('dependency_invalid', '자기 자신과는 관계를 만들 수 없습니다.');
    }
    if (kind === 'depends_on') {
      this.assertDependencyAllowed(ticket, target);
      if (countDependencies(this.repo, ticket.id) >= TICKET_LIMITS.dependsOnMax) {
        throw svcError(
          'dependency_limit',
          `의존은 티켓당 ${TICKET_LIMITS.dependsOnMax}개까지입니다.`,
        );
      }
      const path = findDependencyPath(this.repo, target.id, ticket.id);
      if (path) {
        // `path`는 target에서 ticket까지의 의존 경로이므로 ticket에서 시작하면 순환이 닫힌다.
        const keys = [ticket, ...path.map((id) => this.core.resolveTicket(id))].map((t) => t.key);
        throw svcError('dependency_cycle', '순환 의존은 저장할 수 없습니다.', {
          details: [{ path: 'target', message: keys.join(' → ') }],
        });
      }
    }
    const outbox = new Outbox();
    const row = this.core.tx((r) => {
      if (!addRelation(r, ticket.id, target.id, kind)) return ticket;
      appendTicketEvent(r, {
        ticketId: ticket.id,
        kind: 'relation',
        actor: 'human',
        event: kind,
        toValue: target.key,
        userId,
      });
      return updateTicket(r, ticket.id, {});
    });
    outbox.push({
      type: 'ticket.updated',
      projectId: row.projectId,
      ticketId: row.id,
      data: { fields: ['relations'] },
    });
    this.core.flush(outbox);
    return this.detailOf(row);
  }

  private assertDependencyAllowed(from: TicketRow, to: TicketRow): void {
    const bad = (message: string) =>
      svcError('dependency_invalid', message, { details: [{ path: 'target', message }] });
    if (to.status === 'canceled') throw bad(`${to.key}은(는) 취소되었습니다.`);
    if (from.type === 'subtask') {
      this.assertSubtaskNotStarted(from);
      if (to.type !== 'subtask' || to.parentId !== from.parentId) {
        throw bad('하위 티켓은 같은 상위의 하위 티켓에만 의존할 수 있습니다.');
      }
    } else if (
      !REQUEST_TYPES.includes(from.type) ||
      !REQUEST_TYPES.includes(to.type) ||
      to.parentId !== null
    ) {
      throw bad('요청 티켓은 요청 티켓에만 의존할 수 있습니다.');
    }
  }

  removeRelation(
    ref: string,
    kind: 'depends_on' | 'relates',
    targetRef: string,
    userId: string,
  ): void {
    const { ticket } = this.core.writableTicket(ref);
    let target: TicketRow;
    try {
      target = this.core.resolveTicket(targetRef);
    } catch {
      throw svcError('not_found', '관계를 찾을 수 없습니다.');
    }
    if (kind === 'depends_on') this.assertSubtaskNotStartedForRelation(ticket);
    const outbox = new Outbox();
    this.core.tx((r) => {
      if (!removeRelation(r, ticket.id, target.id, kind)) {
        throw svcError('not_found', '관계를 찾을 수 없습니다.');
      }
      appendTicketEvent(r, {
        ticketId: ticket.id,
        kind: 'relation',
        actor: 'human',
        event: `remove_${kind}`,
        fromValue: target.key,
        userId,
      });
      let cur = updateTicket(r, ticket.id, {});
      // "의존 해제": 선행 취소로 멈춘 티켓은 취소된 선행이 남지 않으면 자동으로 다시 투입한다(5.2절).
      if (
        kind === 'depends_on' &&
        cur.status === 'open' &&
        cur.waitingFor === 'action' &&
        cur.holdReason === 'dependency_canceled' &&
        !listDependencies(r, cur.id).some((d) => d.status === 'canceled')
      ) {
        cur = this.core.applyTransition(
          r,
          cur,
          { type: 'release_dependency' },
          this.core.buildContext(r, cur),
          {
            userId,
            outbox,
          },
        ).row;
      }
      outbox.push({
        type: 'ticket.updated',
        projectId: cur.projectId,
        ticketId: cur.id,
        data: { fields: ['relations'] },
      });
    });
    this.core.flush(outbox);
  }

  private assertSubtaskNotStartedForRelation(t: TicketRow): void {
    if (t.type === 'subtask') this.assertSubtaskNotStarted(t);
  }

  // ---------------- 하위 티켓 ----------------

  addSubtask(ref: string, input: AddSubtaskRequest, userId: string): TicketDetail {
    const { ticket: parent, project } = this.core.writableTicket(ref);
    if (!PARENT_TYPES.includes(parent.type)) {
      throw svcError(
        'invalid_ticket_type',
        '하위 티켓은 신규 개발·이슈·추가 개발 티켓에만 만들 수 있습니다.',
      );
    }
    if (isTerminalStatus(parent.status)) {
      throw svcError('ticket_closed', '완료·취소된 티켓에는 하위 티켓을 추가할 수 없습니다.');
    }
    if (!(SUBTASK_PERSONAS as readonly string[]).includes(input.persona)) {
      throw svcError('validation_failed', '하위 티켓에 배정할 수 없는 역할입니다.', {
        details: [{ path: 'persona', message: SUBTASK_PERSONAS.join(', ') }],
      });
    }
    if (countSubtasks(this.repo, parent.id) >= 100) {
      throw svcError('subtask_limit', '하위 티켓은 100개까지입니다.');
    }
    const deps = this.resolveRefs(project.id, input.dependsOn, 'dependsOn');
    for (const d of deps) {
      if (d.type !== 'subtask' || d.parentId !== parent.id || d.status === 'canceled') {
        throw svcError('dependency_invalid', '같은 상위의 하위 티켓에만 의존할 수 있습니다.', {
          details: [{ path: 'dependsOn', message: `${d.key}은(는) 선행으로 쓸 수 없습니다.` }],
        });
      }
    }
    const outbox = new Outbox();
    const row = this.core.tx((r) => {
      const t = createTicket(r, {
        projectId: project.id,
        type: 'subtask',
        title: input.title,
        description: input.description,
        priority: parent.priority,
        origin: 'admin',
        parentId: parent.id,
        planOrder: maxPlanOrder(r, parent.id) + 1,
        persona: input.persona,
        changeFiles: input.changeFiles ?? null,
        createdBy: userId,
      });
      for (const d of deps) addRelation(r, t.id, d.id, 'depends_on');
      this.core.systemComment(
        r,
        parent.id,
        `하위 티켓 ${t.key}(${input.title})이(가) 추가되었습니다.`,
        'progress',
      );
      appendTicketEvent(r, {
        ticketId: t.id,
        kind: 'transition',
        actor: 'human',
        event: 'create',
        toValue: 'open/none/-',
        userId,
      });
      // 구현이 이미 진행 중이면 바로 배정 대상으로 올린다(그 전이면 계획 단계가 등록한다).
      if (parent.status === 'implementing' && parent.waitingFor === 'none')
        this.core.registerJob(r, t);
      return t;
    });
    outbox.push({
      type: 'ticket.created',
      projectId: project.id,
      ticketId: row.id,
      data: { key: row.key, parentId: parent.id },
    });
    this.core.flush(outbox);
    return this.detailOf(row);
  }

  /** 미착수 하위 티켓의 순서를 바꾼다. 착수한 항목의 순번은 그대로 두고 미착수 항목이 차지한 순번 안에서만 재배치한다. */
  reorderSubtasks(
    ref: string,
    ids: string[],
    ifMatch: (parent: TicketRow) => void,
  ): TicketSummaryDto[] {
    const { ticket: parent } = this.core.writableTicket(ref);
    ifMatch(parent);
    const all = listSubtasks(this.repo, parent.id).filter((s) => s.status !== 'canceled');
    const unstarted = all.filter((s) => s.status === 'open' && s.waitingFor === 'none');
    const want = new Set(unstarted.map((s) => s.id));
    if (
      ids.length !== want.size ||
      new Set(ids).size !== ids.length ||
      !ids.every((id) => want.has(id))
    ) {
      const touched = all.find((s) => ids.includes(s.id) && !want.has(s.id));
      if (touched)
        throw svcError('subtask_started', '이미 착수한 하위 티켓은 순서를 바꿀 수 없습니다.');
      throw svcError('validation_failed', '미착수 하위 티켓 전체를 한 번씩 보내야 합니다.', {
        details: [{ path: 'ids', message: `${want.size}개 필요` }],
      });
    }
    const slots = unstarted.map((s) => s.planOrder!).sort((a, b) => a - b);
    const byId = new Map(unstarted.map((s) => [s.id, s]));
    const outbox = new Outbox();
    this.core.tx((r) => {
      ids.forEach((id, i) => {
        const cur = byId.get(id)!;
        if (cur.planOrder !== slots[i]) updateTicket(r, id, { planOrder: slots[i]! });
      });
      updateTicket(r, parent.id, {});
      appendTicketEvent(r, {
        ticketId: parent.id,
        kind: 'field',
        actor: 'human',
        event: 'subtask_order',
        toValue: ids.length + '개',
      });
    });
    outbox.push({
      type: 'ticket.updated',
      projectId: parent.projectId,
      ticketId: parent.id,
      data: { fields: ['subtasks'] },
    });
    this.core.flush(outbox);
    return this.subtasks(parent.id);
  }

  // ---------------- 동작(run 제어) ----------------

  cancelPreview(ref: string) {
    const t = this.core.resolveTicket(ref);
    const ctx = this.core.buildContext(this.repo, t);
    const res = transition(this.core.stateOf(t), { type: 'cancel' }, ctx);
    const kids = listOpenSubtasks(this.repo, t.id);
    return {
      cancelable: res.ok && t.type !== 'setup',
      blockReason: res.ok
        ? t.type === 'setup'
          ? 'use_wizard_cancel'
          : null
        : mapRejection(res).code,
      subtaskCount: kids.length,
      branches: [] as string[],
      uncommittedCount: 0,
    };
  }

  act(
    ref: string,
    action: TicketAction,
    body: {
      expected: { status: string; waitingFor: string; holdReason: string | null };
      comment?: string | undefined;
    },
    userId: string,
  ): TicketDetail {
    const { ticket } = this.core.writableTicket(ref);
    const cur = {
      status: ticket.status,
      waitingFor: ticket.waitingFor,
      holdReason: ticket.holdReason,
    };
    if (
      body.expected.status !== cur.status ||
      body.expected.waitingFor !== cur.waitingFor ||
      (body.expected.holdReason ?? null) !== cur.holdReason
    ) {
      throw svcError('state_conflict', '티켓 상태가 바뀌어 실행하지 않았습니다.', {
        current: cur,
        details: [
          {
            path: 'expected',
            message: `현재 상태: ${cur.status}/${cur.waitingFor}/${cur.holdReason ?? '-'}`,
          },
        ],
      });
    }
    if (isTerminalStatus(ticket.status)) throw svcError('ticket_closed', '완료·취소된 티켓입니다.');
    if (action === 'cancel' && ticket.type === 'setup') {
      throw svcError('use_wizard_cancel', '설정 티켓은 프로젝트 마법사에서 취소합니다.');
    }
    const job = getActiveJobForTicket(this.repo, ticket.id);
    if (action === 'stop' && !job) {
      throw svcError('action_not_allowed', '중지할 실행·대기 작업이 없습니다.');
    }
    if (action === 'replan' && job?.state === 'running') {
      throw svcError('job_running', '실행 중인 작업이 끝난 뒤에 재계획할 수 있습니다.');
    }
    const outbox = new Outbox();
    const row = this.core.tx((r) => {
      const t0 = this.core.resolveTicket(ticket.id);
      const { row: next } = this.core.applyTransition(
        r,
        t0,
        actionEvent(action, body.comment),
        this.core.buildContext(r, t0),
        {
          userId,
          outbox,
          // "일시정지"는 실행 중인 run을 끝까지 둔다(T-C-09). "중지"만 프로세스를 끝낸다.
          skipEffects: action === 'pause' ? ['stop_processes'] : [],
        },
      );
      // 21 6.2절: 자가 장애 티켓의 "재시도"는 AI run 15회를 새로 부여한다.
      if (action === 'retry' && next.origin === 'system') {
        updateTicket(r, next.id, { incidentRunCount: 0 });
      }
      this.core.systemComment(
        r,
        ticket.id,
        `관리자가 "${ACTION_LABEL[action]}"을(를) 눌렀습니다.`,
        'note',
        {
          action,
          userId,
        },
      );
      if (body.comment) {
        createComment(r, {
          ticketId: ticket.id,
          author: 'admin',
          kind: 'note',
          body: body.comment,
          source: 'web',
          userId,
        });
      }
      return next;
    });
    this.core.flush(outbox);
    return this.detailOf(row);
  }
}

function filterOf(q: TicketListQuery): TicketFilter {
  const f: TicketFilter = {};
  const set = <K extends keyof TicketFilter>(k: K, v: TicketFilter[K] | undefined): void => {
    if (v !== undefined) f[k] = v;
  };
  set('projectId', q.projectId);
  set('type', q.type);
  set('status', q.status);
  set('priority', q.priority);
  set('waitingFor', q.waitingFor);
  set('holdReason', q.holdReason);
  set('persona', q.persona);
  set('origin', q.origin);
  set('grade', q.grade);
  set('applyState', q.applyState);
  set('label', q.label);
  set('createdFrom', q.createdFrom);
  set('createdTo', q.createdTo);
  set('updatedFrom', q.updatedFrom);
  set('updatedTo', q.updatedTo);
  set('quick', q.quick);
  set('q', q.q);
  set('includeSubtasks', q.includeSubtasks);
  set('includeSetup', q.includeSetup);
  return f;
}
