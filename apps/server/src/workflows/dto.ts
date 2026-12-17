import type {
  ApplyState,
  BlockedBy,
  Grade,
  HoldReason,
  Persona,
  TicketStatus,
  TicketType,
  WaitingFor,
} from '@devserver/shared';
import type { RepoDeps } from '../db/repos/deps.js';
import {
  getLabelsFor,
  listDependencies,
  listRelated,
  subtaskProgress,
  type AttachmentRow,
  type CommentRow,
  type DecisionRequestRow,
  type ApprovalRow,
  type JobRow,
  type TicketRow,
} from '../db/repos/index.js';
import {
  findApprovalByComment,
  findDecisionByComment,
  getActiveJobForTicket,
  getOpenDecisionRequest,
  getPendingApproval,
  getRun,
  listAnchorsFor,
  listApprovalDocuments,
  listAttachmentsOfComments,
  listDescriptionAttachments,
  countUnresolvedAnchors,
  getJobsRunningFor,
} from '../db/repos/index.js';
import { makeEtagValue } from './etag.js';

// 12 2절: 응답 DTO. DB 행(내부 값 포함)을 공개 스키마로 바꾼다. `storedPath`·해시된 토큰 등은 싣지 않는다.

export interface AttachmentDto {
  id: string;
  ticketId: string;
  commentId: string | null;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
  deletedAt: number | null;
  createdAt: number;
}

export const attachmentDto = (a: AttachmentRow): AttachmentDto => ({
  id: a.id,
  ticketId: a.ticketId,
  commentId: a.commentId,
  fileName: a.fileName,
  mimeType: a.mimeType,
  sizeBytes: a.sizeBytes,
  sha256: a.sha256,
  deletedAt: a.deletedAt,
  createdAt: a.createdAt,
});

export interface TicketRefDto {
  id: string;
  key: string;
  title: string;
  status: TicketStatus;
}

export const ticketRef = (t: TicketRow): TicketRefDto => ({
  id: t.id,
  key: t.key,
  title: t.title,
  status: t.status,
});

export interface TicketSummaryDto {
  id: string;
  projectId: string;
  number: number;
  key: string;
  type: TicketType;
  title: string;
  status: TicketStatus;
  waitingFor: WaitingFor;
  holdReason: HoldReason | null;
  waitingSinceAt: number | null;
  priority: TicketRow['priority'];
  labels: string[];
  parentId: string | null;
  planOrder: number | null;
  running: boolean;
  progress: { done: number; total: number } | null;
  origin: TicketRow['origin'];
  persona: Persona | null;
  activePersona: Persona | null;
  grade: Grade | null;
  applyState: ApplyState | null;
  blockedBy: BlockedBy | null;
  createdAt: number;
  updatedAt: number;
  completedAt: number | null;
  etag: string;
}

/** 목록 항목들을 한 번에 변환한다(라벨·진행률·실행 여부는 묶음 조회). */
export function ticketSummaries(deps: RepoDeps, rows: TicketRow[]): TicketSummaryDto[] {
  const ids = rows.map((r) => r.id);
  const labels = getLabelsFor(deps, ids);
  const parents = rows.filter((r) => r.type !== 'subtask' && r.type !== 'setup').map((r) => r.id);
  const progress = subtaskProgress(deps, parents);
  const running = getJobsRunningFor(deps, ids);
  return rows.map((r) => {
    const job = running.get(r.id);
    return {
      id: r.id,
      projectId: r.projectId,
      number: r.number,
      key: r.key,
      type: r.type,
      title: r.title,
      status: r.status,
      waitingFor: r.waitingFor,
      holdReason: r.holdReason,
      waitingSinceAt: r.waitingSinceAt,
      priority: r.priority,
      labels: labels.get(r.id) ?? [],
      parentId: r.parentId,
      planOrder: r.planOrder,
      running: job !== undefined,
      progress: progress.get(r.id) ?? null,
      origin: r.origin,
      persona: r.persona,
      activePersona: job?.persona ?? null,
      grade: r.grade,
      applyState: r.applyState,
      blockedBy: null,
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
      completedAt: r.completedAt,
      etag: makeEtagValue(r.updatedAt),
    };
  });
}

export interface DecisionDto {
  id: string;
  ticketId: string;
  questionCommentId: string;
  answerCommentId: string | null;
  runId: string | null;
  mode: 'ask' | 'pause';
  stage: string;
  summary: string;
  options: { no: number; text: string; recommended: boolean }[];
  state: 'open' | 'answered' | 'expired';
  selectedOption: number | null;
  answeredAt: number | null;
  createdAt: number;
}

export function decisionOptions(d: DecisionRequestRow): DecisionDto['options'] {
  const raw = JSON.parse(d.optionsJson) as { no: number; text: string; recommended?: boolean }[];
  return raw.map((o) => ({ no: o.no, text: o.text, recommended: o.recommended === true }));
}

export const decisionDto = (d: DecisionRequestRow): DecisionDto => ({
  id: d.id,
  ticketId: d.ticketId,
  questionCommentId: d.questionCommentId,
  answerCommentId: d.answerCommentId,
  runId: d.runId,
  mode: d.mode,
  stage: d.stage,
  summary: d.summary,
  options: decisionOptions(d),
  state: d.state,
  selectedOption: d.selectedOption,
  answeredAt: d.answeredAt,
  createdAt: d.createdAt,
});

export interface ApprovalDto {
  id: string;
  ticketId: string;
  kind: ApprovalRow['kind'];
  state: ApprovalRow['state'];
  requestCommentId: string;
  decisionCommentId: string | null;
  commitSha: string;
  baseCommitSha: string | null;
  criteria: string[] | null;
  returnStatus: ApprovalRow['returnStatus'];
  versionName: string | null;
  artifactSha256: string | null;
  track: string | null;
  userFraction: number | null;
  documents: { path: string; blobSha: string | null }[];
  unresolvedCommentCount: number;
  decidedBy: string | null;
  decidedAt: number | null;
  expiredReason: string | null;
  createdAt: number;
}

export function approvalDto(deps: RepoDeps, a: ApprovalRow): ApprovalDto {
  const documents = listApprovalDocuments(deps, a.id).map((d) => ({
    path: d.path,
    blobSha: d.blobSha,
  }));
  return {
    id: a.id,
    ticketId: a.ticketId,
    kind: a.kind,
    state: a.state,
    requestCommentId: a.requestCommentId,
    decisionCommentId: a.decisionCommentId,
    commitSha: a.commitSha,
    baseCommitSha: a.baseCommitSha,
    criteria: a.criteriaJson ? (JSON.parse(a.criteriaJson) as string[]) : null,
    returnStatus: a.returnStatus,
    versionName: a.versionName,
    artifactSha256: a.artifactSha256,
    track: a.track,
    userFraction: a.userFraction,
    documents,
    unresolvedCommentCount:
      a.kind === 'spec' && a.state === 'pending'
        ? countUnresolvedAnchors(
            deps,
            a.ticketId,
            documents.map((d) => d.path),
          )
        : 0,
    decidedBy: a.decidedBy,
    decidedAt: a.decidedAt,
    expiredReason: a.expiredReason,
    createdAt: a.createdAt,
  };
}

export interface CommentDto {
  id: string;
  ticketId: string;
  author: CommentRow['author'];
  kind: CommentRow['kind'];
  body: string;
  source: CommentRow['source'];
  userId: string | null;
  runId: string | null;
  persona: Persona | null;
  meta: Record<string, unknown> | null;
  editedAt: number | null;
  deletedAt: number | null;
  createdAt: number;
  attachments: AttachmentDto[];
  anchor: {
    path: string;
    commitSha: string;
    heading: string | null;
    lineStart: number | null;
    lineEnd: number | null;
    quote: string | null;
    resolvedAt: number | null;
    outdated: boolean;
  } | null;
  decisionRequestId: string | null;
  approvalId: string | null;
  etag: string;
}

export const commentEtagValue = (c: Pick<CommentRow, 'editedAt' | 'createdAt'>): number =>
  c.editedAt ?? c.createdAt;

/** 코멘트 묶음을 DTO로(첨부·앵커·연결된 질문/승인·페르소나는 묶음 조회). 삭제된 코멘트의 본문은 빈 값이다. */
export function commentDtos(deps: RepoDeps, rows: CommentRow[]): CommentDto[] {
  const ids = rows.map((r) => r.id);
  const atts = new Map<string, AttachmentDto[]>();
  for (const a of listAttachmentsOfComments(deps, ids)) {
    if (!a.commentId) continue;
    const list = atts.get(a.commentId) ?? [];
    list.push(attachmentDto(a));
    atts.set(a.commentId, list);
  }
  const anchors = new Map(listAnchorsFor(deps, ids).map((a) => [a.commentId, a]));
  const decisionBy = new Map<string, string>();
  for (const d of findDecisionByComment(deps, ids)) {
    decisionBy.set(d.questionCommentId, d.id);
    if (d.answerCommentId) decisionBy.set(d.answerCommentId, d.id);
  }
  const approvalBy = new Map<string, string>();
  for (const a of findApprovalByComment(deps, ids)) {
    approvalBy.set(a.requestCommentId, a.id);
    if (a.decisionCommentId) approvalBy.set(a.decisionCommentId, a.id);
  }
  return rows.map((c) => {
    const anchor = anchors.get(c.id);
    const meta = c.metaJson ? (JSON.parse(c.metaJson) as Record<string, unknown>) : null;
    return {
      id: c.id,
      ticketId: c.ticketId,
      author: c.author,
      kind: c.kind,
      body: c.deletedAt !== null ? '' : c.body,
      source: c.source,
      userId: c.userId,
      runId: c.runId,
      persona: c.runId ? (getRun(deps, c.runId)?.persona ?? null) : null,
      meta: meta && typeof meta === 'object' && !Array.isArray(meta) ? meta : null,
      editedAt: c.editedAt,
      deletedAt: c.deletedAt,
      createdAt: c.createdAt,
      attachments: c.deletedAt !== null ? [] : (atts.get(c.id) ?? []),
      anchor: anchor
        ? {
            path: anchor.path,
            commitSha: anchor.commitSha,
            heading: anchor.heading,
            lineStart: anchor.lineStart,
            lineEnd: anchor.lineEnd,
            quote: anchor.quote,
            resolvedAt: anchor.resolvedAt,
            outdated: false,
          }
        : null,
      decisionRequestId: decisionBy.get(c.id) ?? null,
      approvalId: approvalBy.get(c.id) ?? null,
      etag: makeEtagValue(commentEtagValue(c)),
    };
  });
}

export const commentDto = (deps: RepoDeps, row: CommentRow): CommentDto =>
  commentDtos(deps, [row])[0]!;

export interface TicketDetailExtras {
  dependsOn: TicketRefDto[];
  relates: TicketRefDto[];
  attachments: AttachmentDto[];
  openDecision: DecisionDto | null;
  pendingApproval: ApprovalDto | null;
  queue: {
    jobId: string;
    state: JobRow['state'];
    blockedBy: BlockedBy | null;
    blockedDetail: string | null;
  } | null;
  childWaiting: boolean;
}

/** 대기 중 작업의 실제 막힘 사유 조회(스케줄러 `explain` 기반). 막히지 않았으면 null */
export type ExplainJob = (jobId: string) => { blockedBy: BlockedBy; detail: string } | null;

/** `Ticket`의 상세 필드(12 2절). 요약 필드와 합쳐 응답한다. */
export function ticketExtras(
  deps: RepoDeps,
  t: TicketRow,
  childWaiting: boolean,
  explainJob?: ExplainJob,
): TicketDetailExtras {
  const dependsOn = listDependencies(deps, t.id);
  const open = getOpenDecisionRequest(deps, t.id);
  const pending = getPendingApproval(deps, t.id);
  const job = getActiveJobForTicket(deps, t.id);
  let blockedBy: BlockedBy | null = null;
  let blockedDetail: string | null = null;
  if (job && job.state === 'queued') {
    const blocker = dependsOn.find((d) => d.status !== 'done');
    if (blocker) {
      blockedBy = 'dependency';
      blockedDetail = `선행 ${blocker.key} 대기`;
    }
    // 선행 티켓이 있으면 그 사유를 먼저 보인다. 없으면 스케줄러가 실제로 판정한 사유를 채운다.
    if (!blocker) {
      try {
        const real = explainJob?.(job.id);
        if (real) {
          blockedBy = real.blockedBy;
          blockedDetail = real.detail;
        }
      } catch {
        // 사유 조회 실패는 상세 응답을 막지 않는다.
      }
    }
  }
  return {
    dependsOn: dependsOn.map(ticketRef),
    relates: listRelated(deps, t.id).map(ticketRef),
    attachments: listDescriptionAttachments(deps, t.id).map(attachmentDto),
    openDecision: open ? decisionDto(open) : null,
    pendingApproval: pending ? approvalDto(deps, pending) : null,
    queue: job ? { jobId: job.id, state: job.state, blockedBy, blockedDetail } : null,
    childWaiting,
  };
}
