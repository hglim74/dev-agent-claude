import { recordSpecApprovals } from './spec/approval.js';
import fs from 'node:fs';
import path from 'node:path';
import type { AnswerRequest } from '@devserver/shared';
import type { RepoDeps } from '../db/repos/deps.js';
import {
  enqueueJob,
  addCommentAnchor,
  answerDecisionRequest,
  appendTicketEvent,
  countAttachmentsOf,
  createAttachment,
  createComment,
  decideApproval,
  appendAudit,
  editComment,
  getActiveJobForTicket,
  getApproval,
  getAttachment,
  getComment,
  getCommentAnchor,
  getDecisionRequest,
  listApprovals,
  listAttachmentsOfComments,
  listCommentRevisions,
  listCommentsPage,
  markJobWaiting,
  resolveCommentAnchor,
  setDecisionMode,
  setJobWaitReason,
  softDeleteAttachment,
  softDeleteNote,
  unresolveCommentAnchor,
  updateTicket,
  type ApprovalRow,
  type AttachmentRow,
  type CommentRow,
  type DecisionRequestRow,
  type TicketRow,
  countUnresolvedAnchors,
  listApprovalDocuments,
} from '../db/repos/index.js';
import { transitionApply } from './transitions/apply.js';
import { IMAGE_EXTENSIONS, looksLikeImage, type IncomingFile } from './attachment-store.js';
import {
  approvalDto,
  attachmentDto,
  commentDto,
  commentDtos,
  commentEtagValue,
  decisionDto,
  decisionOptions,
  type ApprovalDto,
  type AttachmentDto,
  type CommentDto,
  type DecisionDto,
} from './dto.js';
import { svcError } from './errors.js';
import { Outbox, mapRejection } from './ticket-core.js';
import type { TicketService, TicketDetail } from './ticket-service.js';

// 04 4~5절·12 6~7절: 코멘트, 질문 답변, 승인·반려, 첨부.
// 사람의 답변·지시·승인은 이 서비스를 거쳐 코멘트로 저장된 것만 재개의 근거가 된다(FR-TKT-11).

export interface AnchorInput {
  path: string;
  commitSha: string;
  heading?: string | null | undefined;
  lineStart?: number | null | undefined;
  lineEnd?: number | null | undefined;
  quote?: string | null | undefined;
}

export interface ApproveInput {
  commitSha: string;
  baseCommitSha?: string | undefined;
  versionName?: string | undefined;
  artifactSha256?: string | undefined;
  opinion?: string | undefined;
  acknowledgeUnresolved?: boolean | undefined;
  acknowledgeProtected?: boolean | undefined;
}

export interface AnswerResult {
  accepted: boolean;
  comment: CommentDto;
  decision: DecisionDto;
  requiresResume: boolean;
}

/** 문서 경로 앵커의 상대 경로 검사: 절대 경로·`..`·NUL을 거부한다. */
export function checkAnchorPath(p: string): string {
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f]/.test(p) || p.startsWith('/') || p.includes('\\')) {
    throw svcError('path_denied', '문서 경로가 올바르지 않습니다.');
  }
  const norm = path.posix.normalize(p);
  if (norm === '.' || norm.startsWith('../') || norm === '..') {
    throw svcError('path_denied', '문서 경로가 올바르지 않습니다.');
  }
  return norm;
}

export class DialogService {
  constructor(private readonly tickets: TicketService) {}

  private get core() {
    return this.tickets.core;
  }
  private get repo(): RepoDeps {
    return this.core.repo;
  }

  // ---------------- 코멘트 ----------------

  listComments(
    ref: string,
    o: {
      order: 'asc' | 'desc';
      kinds?: string[] | undefined;
      limit: number;
      cursor?: { sort: string | number; id: string } | undefined;
    },
  ) {
    const t = this.core.resolveTicket(ref);
    const rows = listCommentsPage(this.repo, t.id, {
      order: o.order,
      ...(o.kinds ? { kinds: o.kinds } : {}),
      limit: o.limit,
      ...(o.cursor ? { cursor: { sort: Number(o.cursor.sort), id: o.cursor.id } } : {}),
    });
    return {
      rows,
      sortValue: (c: CommentRow) => c.createdAt,
      dtos: (cs: CommentRow[]) => commentDtos(this.repo, cs),
    };
  }

  comment(id: string): { dto: CommentDto; etagValue: number } {
    const c = this.requireComment(id);
    this.core.resolveTicket(c.ticketId);
    return { dto: commentDto(this.repo, c), etagValue: commentEtagValue(c) };
  }

  private requireComment(id: string): CommentRow {
    const c = getComment(this.repo, id);
    if (!c) throw svcError('not_found', '코멘트를 찾을 수 없습니다.');
    return c;
  }

  postNote(
    ref: string,
    input: { body: string; anchor?: AnchorInput | undefined },
    userId: string,
    files: IncomingFile[] = [],
  ): CommentDto {
    const { ticket, project } = this.core.writableTicket(ref);
    const anchorPath = input.anchor ? checkAnchorPath(input.anchor.path) : null;
    this.tickets.store.validate(files);
    const saved = files.length > 0 ? this.tickets.store.save(project.slug, files) : [];
    const outbox = new Outbox();
    try {
      const c = this.core.tx((r) => {
        const { comment } = createComment(r, {
          ticketId: ticket.id,
          author: 'admin',
          kind: 'note',
          body: input.body,
          source: 'web',
          userId,
        });
        if (input.anchor && anchorPath) {
          addCommentAnchor(r, {
            commentId: comment.id,
            path: anchorPath,
            commitSha: input.anchor.commitSha,
            heading: input.anchor.heading ?? null,
            lineStart: input.anchor.lineStart ?? null,
            lineEnd: input.anchor.lineEnd ?? null,
            quote: input.anchor.quote ?? null,
          });
        }
        for (const s of saved)
          createAttachment(r, { ticketId: ticket.id, commentId: comment.id, ...s });
        return comment;
      });
      outbox.push({
        type: 'comment.created',
        projectId: ticket.projectId,
        ticketId: ticket.id,
        data: { commentId: c.id, kind: c.kind },
      });
      this.core.flush(outbox);
      return commentDto(this.repo, c);
    } catch (e) {
      this.tickets.store.remove(saved.map((s) => s.storedPath));
      throw e;
    }
  }

  /** 관리자의 웹 `note`만 고치거나 지울 수 있다(4.4절). */
  private requireEditable(id: string, ifMatch: (etagValue: number) => void): CommentRow {
    const c = this.requireComment(id);
    const t = this.core.resolveTicket(c.ticketId);
    this.core.assertWritable(this.core.projectOf(t));
    if (c.kind !== 'note' || c.author !== 'admin' || c.source !== 'web' || c.deletedAt !== null) {
      throw svcError('not_editable', '관리자가 작성한 일반 코멘트만 고치거나 지울 수 있습니다.');
    }
    ifMatch(commentEtagValue(c));
    return c;
  }

  editNote(id: string, body: string, ifMatch: (etagValue: number) => void): CommentDto {
    const c = this.requireEditable(id, ifMatch);
    const next = editComment(this.repo, c.id, body);
    if (!next) throw svcError('not_editable', '삭제된 코멘트는 고칠 수 없습니다.');
    this.core.bus.publish({
      type: 'comment.updated',
      ticketId: c.ticketId,
      data: { commentId: c.id },
    });
    return commentDto(this.repo, next);
  }

  deleteNote(id: string, ifMatch: (etagValue: number) => void): void {
    const c = this.requireEditable(id, ifMatch);
    this.core.tx((r) => {
      if (!softDeleteNote(r, c.id)) throw svcError('not_editable', '이미 삭제된 코멘트입니다.');
      for (const a of listCommentAttachments(r, c.id)) softDeleteAttachment(r, a.id);
    });
    this.core.bus.publish({
      type: 'comment.deleted',
      ticketId: c.ticketId,
      data: { commentId: c.id },
    });
  }

  revisions(id: string) {
    const c = this.requireComment(id);
    this.core.resolveTicket(c.ticketId);
    return listCommentRevisions(this.repo, c.id).map((v) => ({
      body: v.body,
      createdAt: v.createdAt,
    }));
  }

  setResolved(id: string, resolved: boolean): CommentDto {
    const c = this.requireComment(id);
    const t = this.core.resolveTicket(c.ticketId);
    this.core.assertWritable(this.core.projectOf(t));
    if (!getCommentAnchor(this.repo, c.id)) {
      throw svcError(
        'not_anchor_comment',
        '문서 검토 코멘트(앵커가 있는 코멘트)만 해결 처리할 수 있습니다.',
      );
    }
    if (resolved) resolveCommentAnchor(this.repo, c.id);
    else unresolveCommentAnchor(this.repo, c.id);
    return commentDto(this.repo, this.requireComment(id));
  }

  // ---------------- 질문 답변 ----------------

  decision(id: string): DecisionDto {
    const d = this.requireDecision(id);
    this.core.resolveTicket(d.ticketId);
    return decisionDto(d);
  }

  private requireDecision(id: string): DecisionRequestRow {
    const d = getDecisionRequest(this.repo, id);
    if (!d) throw svcError('not_found', '질문을 찾을 수 없습니다.');
    return d;
  }

  answer(
    id: string,
    input: AnswerRequest,
    userId: string,
    files: IncomingFile[] = [],
  ): AnswerResult {
    const d0 = this.requireDecision(id);
    const { ticket, project } = this.core.writableTicket(d0.ticketId);
    if (d0.state === 'expired') {
      throw svcError(
        'decision_expired',
        '만료된 질문입니다. 남길 의견은 일반 코멘트로 작성하세요.',
      );
    }
    const options = decisionOptions(d0);
    const picked = input.selectedOption;
    const option = picked === undefined ? undefined : options.find((o) => o.no === picked);
    if (picked !== undefined && !option && d0.state === 'open') {
      throw svcError('invalid_option', `선택지 번호가 올바르지 않습니다(1~${options.length}).`, {
        details: [{ path: 'selectedOption', message: options.map((o) => o.no).join(', ') }],
      });
    }
    const text = input.text?.trim() ?? '';
    const body = option ? `선택지 ${option.no}: ${option.text}${text ? `\n\n${text}` : ''}` : text;
    if (body === '') {
      throw svcError('validation_failed', '답변을 입력하세요.', {
        details: [{ path: 'text', message: '빈 답변으로 권장안을 채택할 수 없습니다.' }],
      });
    }
    this.tickets.store.validate(files);
    const saved = files.length > 0 ? this.tickets.store.save(project.slug, files) : [];
    const outbox = new Outbox();
    try {
      const out = this.core.tx((r): AnswerResult => {
        const d = getDecisionRequest(r, id)!;
        const t = this.core.resolveTicket(ticket.id);
        const late = d.state !== 'open';
        const { comment } = createComment(r, {
          ticketId: t.id,
          author: 'admin',
          kind: late ? 'note' : 'answer',
          body: late ? `[이미 답변된 질문] ${body}` : body,
          source: 'web',
          userId,
          meta: {
            decisionRequestId: d.id,
            ...(late ? { lateAnswer: true } : { selectedOption: picked ?? null }),
          },
        });
        for (const s of saved) createAttachment(r, { ticketId: t.id, commentId: comment.id, ...s });
        if (late) {
          return {
            accepted: false,
            comment: commentDto(r, comment),
            decision: decisionDto(d),
            requiresResume: false,
          };
        }
        // 첫 번째로 접수된 답변만 유효하다(DB 조건부 갱신).
        if (
          !answerDecisionRequest(r, d.id, {
            answerCommentId: comment.id,
            selectedOption: picked ?? null,
          })
        ) {
          throw svcError('already_answered', '이미 답변된 질문입니다.');
        }
        appendTicketEvent(r, {
          ticketId: t.id,
          kind: 'waiting',
          actor: 'human',
          event: 'answer',
          toValue: option ? `선택지 ${option.no}` : '자유 입력',
          userId,
        });
        let requiresResume = true;
        if (d.mode === 'ask' && t.waitingFor === 'answer') {
          this.core.applyTransition(r, t, { type: 'answered' }, this.core.buildContext(r, t), {
            userId,
            outbox,
          });
          this.core.systemComment(r, t.id, '답변을 반영해 재개합니다.', 'progress');
          requiresResume = false;
        }
        outbox.push({
          type: 'decision.answered',
          projectId: t.projectId,
          ticketId: t.id,
          data: { decisionId: d.id, requiresResume },
        });
        return {
          accepted: true,
          comment: commentDto(r, comment),
          decision: decisionDto(getDecisionRequest(r, d.id)!),
          requiresResume,
        };
      });
      this.core.flush(outbox);
      return out;
    } catch (e) {
      this.tickets.store.remove(saved.map((s) => s.storedPath));
      throw e;
    }
  }

  /** 질문을 미해결로 두고 `question_paused`로 멈춘다. */
  pauseDecision(id: string, userId: string): DecisionDto {
    const d0 = this.requireDecision(id);
    const { ticket } = this.core.writableTicket(d0.ticketId);
    if (d0.state === 'answered') throw svcError('already_answered', '이미 답변된 질문입니다.');
    if (d0.state === 'expired') throw svcError('decision_expired', '만료된 질문입니다.');
    const outbox = new Outbox();
    this.core.tx((r) => {
      setDecisionMode(r, d0.id, 'pause');
      const t = this.core.resolveTicket(ticket.id);
      if (t.waitingFor === 'answer') {
        const job = getActiveJobForTicket(r, t.id);
        if (job?.state === 'waiting') setJobWaitReason(r, job.id, 'action');
        else if (job) markJobWaiting(r, job.id, 'action');
        updateTicket(r, t.id, {
          waitingFor: 'action',
          holdReason: 'question_paused',
          waitingSinceAt: r.clock.now(),
        });
        appendTicketEvent(r, {
          ticketId: t.id,
          kind: 'waiting',
          actor: 'human',
          event: 'W-QPAUSE',
          fromValue: `${t.status}/answer/-`,
          toValue: `${t.status}/action/question_paused`,
          userId,
        });
        this.core.systemComment(
          r,
          t.id,
          '관리자가 질문을 보류했습니다. 답변 후 "재개"를 눌러야 이어집니다.',
        );
        outbox.push({
          type: 'ticket.updated',
          projectId: t.projectId,
          ticketId: t.id,
          data: { holdReason: 'question_paused' },
        });
      }
    });
    this.core.flush(outbox);
    return decisionDto(this.requireDecision(id));
  }

  // ---------------- 승인 ----------------

  approvalsOf(ref: string): ApprovalDto[] {
    const t = this.core.resolveTicket(ref);
    return listApprovals(this.repo, t.id).map((a) => approvalDto(this.repo, a));
  }

  approval(id: string): ApprovalDto {
    return approvalDto(this.repo, this.requireApproval(id));
  }

  requireApproval(id: string): ApprovalRow {
    const a = getApproval(this.repo, id);
    if (!a) throw svcError('not_found', '승인 요청을 찾을 수 없습니다.');
    this.core.resolveTicket(a.ticketId);
    return a;
  }

  private checkDecidable(a: ApprovalRow, t: TicketRow, input: { commitSha: string }): void {
    if (a.state === 'approved' || a.state === 'rejected') {
      throw svcError('already_decided', '이미 처리된 승인 요청입니다.', {
        current: { state: a.state },
      });
    }
    if (a.state === 'expired') {
      throw svcError('approval_expired', '만료된 승인 요청입니다. 새 요청을 확인하세요.');
    }
    if (a.kind !== 'apply' && t.waitingFor === 'action' && t.holdReason === 'paused') {
      throw svcError('ticket_paused', '일시정지된 티켓입니다. 먼저 "재개"하세요.');
    }
    if (input.commitSha !== a.commitSha) {
      throw svcError('stale_target', '승인 대상이 바뀌었습니다. 최신 요청을 확인하세요.', {
        current: { commitSha: a.commitSha },
        details: [{ path: 'commitSha', message: `현재 대상: ${a.commitSha}` }],
      });
    }
  }

  approve(
    id: string,
    input: ApproveInput,
    userId: string,
  ): { approval: ApprovalDto; ticket: TicketDetail } {
    const a0 = this.requireApproval(id);
    const { ticket } = this.core.writableTicket(a0.ticketId);
    this.checkDecidable(a0, ticket, input);
    if (a0.kind === 'release') {
      if (!input.versionName || !input.artifactSha256) {
        throw svcError('validation_failed', '릴리즈 승인에는 버전과 산출물 SHA-256이 필요합니다.', {
          details: [
            ...(input.versionName ? [] : [{ path: 'versionName', message: '필수' }]),
            ...(input.artifactSha256 ? [] : [{ path: 'artifactSha256', message: '필수' }]),
          ],
        });
      }
      if (input.versionName !== a0.versionName || input.artifactSha256 !== a0.artifactSha256) {
        throw svcError('stale_target', '승인 대상(버전·산출물)이 바뀌었습니다.', {
          current: { versionName: a0.versionName, artifactSha256: a0.artifactSha256 },
        });
      }
    }
    if (a0.kind === 'apply') {
      if (!input.baseCommitSha) {
        throw svcError('validation_failed', '운영 반영 승인에는 baseCommitSha가 필요합니다.', {
          details: [{ path: 'baseCommitSha', message: '필수' }],
        });
      }
      if (input.baseCommitSha !== a0.baseCommitSha) {
        throw svcError('stale_target', '실행 중인 버전이 바뀌었습니다.', {
          current: { baseCommitSha: a0.baseCommitSha, commitSha: a0.commitSha },
        });
      }
    }
    if (a0.kind === 'apply' && input.acknowledgeProtected !== true) {
      // 21 7.3절·SD-3: 보호 영역을 바꾼 반영은 파일 목록을 따로 확인해야 한다.
      const meta = getComment(this.repo, a0.requestCommentId)?.metaJson;
      let files: { path: string }[] = [];
      try {
        files = meta
          ? ((JSON.parse(meta) as { protectedFiles?: { path: string }[] }).protectedFiles ?? [])
          : [];
      } catch {
        files = [];
      }
      if (files.length > 0) {
        throw svcError(
          'protected_files_unconfirmed',
          `보호 영역 파일 ${files.length}개를 바꾼 수정입니다. 목록을 확인했다고 표시해야 승인할 수 있습니다.`,
          { details: files.slice(0, 20).map((f) => ({ path: f.path, message: '보호 영역' })) },
        );
      }
    }
    if (a0.kind === 'spec') {
      const paths = listApprovalDocuments(this.repo, a0.id).map((d) => d.path);
      const n = countUnresolvedAnchors(this.repo, ticket.id, paths);
      if (n > 0 && input.acknowledgeUnresolved !== true) {
        throw svcError('unresolved_comments', `해결되지 않은 문서 코멘트가 ${n}건 있습니다.`, {
          details: [{ path: 'acknowledgeUnresolved', message: `${n}건` }],
        });
      }
    }
    const outbox = new Outbox();
    this.core.tx((r) => {
      const t = this.core.resolveTicket(ticket.id);
      const { comment } = createComment(r, {
        ticketId: t.id,
        author: 'admin',
        kind: 'approval',
        body: input.opinion?.trim() ? input.opinion.trim() : '승인했습니다.',
        source: 'web',
        userId,
        meta: { approvalId: a0.id, approvalKind: a0.kind },
      });
      if (
        !decideApproval(r, a0.id, {
          state: 'approved',
          decisionCommentId: comment.id,
          decidedBy: userId,
        })
      ) {
        throw svcError('already_decided', '이미 처리된 승인 요청입니다.');
      }
      if (a0.kind === 'spec') recordSpecApprovals(r, a0, t.projectId, userId);
      this.advanceAfterDecision(r, t, a0, 'approve', userId, outbox);
    });
    this.core.flush(outbox);
    return { approval: this.approval(id), ticket: this.tickets.detail(ticket.id) };
  }

  reject(
    id: string,
    input: { commitSha: string; reason: string },
    userId: string,
    files: IncomingFile[] = [],
  ): { approval: ApprovalDto; ticket: TicketDetail } {
    const a0 = this.requireApproval(id);
    const { ticket, project } = this.core.writableTicket(a0.ticketId);
    this.checkDecidable(a0, ticket, input);
    this.tickets.store.validate(files);
    const saved = files.length > 0 ? this.tickets.store.save(project.slug, files) : [];
    const outbox = new Outbox();
    try {
      this.core.tx((r) => {
        const t = this.core.resolveTicket(ticket.id);
        const { comment } = createComment(r, {
          ticketId: t.id,
          author: 'admin',
          kind: 'rejection',
          body: input.reason,
          source: 'web',
          userId,
          meta: { approvalId: a0.id, approvalKind: a0.kind },
        });
        for (const s of saved) createAttachment(r, { ticketId: t.id, commentId: comment.id, ...s });
        if (
          !decideApproval(r, a0.id, {
            state: 'rejected',
            decisionCommentId: comment.id,
            decidedBy: userId,
          })
        ) {
          throw svcError('already_decided', '이미 처리된 승인 요청입니다.');
        }
        this.advanceAfterDecision(r, t, a0, 'reject', userId, outbox, input.reason);
      });
    } catch (e) {
      this.tickets.store.remove(saved.map((s) => s.storedPath));
      throw e;
    }
    this.core.flush(outbox);
    return { approval: this.approval(id), ticket: this.tickets.detail(ticket.id) };
  }

  /** 승인·반려 결과를 티켓 상태에 반영한다. 종류별 전이표는 05 4~7절·5.1절. */
  private advanceAfterDecision(
    r: RepoDeps,
    t: TicketRow,
    a: ApprovalRow,
    decision: 'approve' | 'reject',
    userId: string,
    outbox: Outbox,
    reason = '',
  ): void {
    const ctx = {
      ...this.core.buildContext(r, t),
      approvalTargetMatches: true,
      approvalReturnStatus: a.returnStatus,
    };
    if (a.kind === 'apply') {
      const res = transitionApply(
        t.applyState,
        decision === 'approve'
          ? { type: 'approve', reauthenticated: true, targetMatches: true }
          : { type: 'reject', note: reason },
      );
      if (!res.ok)
        throw mapRejection({
          ok: false,
          code: res.code,
          message: res.message,
          ...(res.guard ? { guard: res.guard } : {}),
        });
      updateTicket(r, t.id, { applyState: res.next });
      // 21 8.4절 감사 `selfheal.apply_approve`·`selfheal.apply_reject`, 거부 사유는 코멘트로도 남긴다.
      appendAudit(r, {
        actorType: 'admin',
        actorId: userId,
        action: decision === 'approve' ? 'selfheal.apply_approve' : 'selfheal.apply_reject',
        targetType: 'ticket',
        targetId: t.id,
        projectId: t.projectId,
        after: decision === 'reject' ? { reason } : { commitSha: a.commitSha },
        result: 'success',
      });
      if (decision === 'reject') {
        this.core.systemComment(
          r,
          t.id,
          `운영 반영을 거부했습니다.${reason ? ` 사유: ${reason}` : ''} 머지는 남아 있으며 "되돌리기 티켓 만들기"를 쓸 수 있습니다.`,
          'note',
          { event: 'apply_rejected' },
        );
      }
      appendTicketEvent(r, {
        ticketId: t.id,
        kind: 'apply',
        actor: res.actor,
        event: res.ruleId,
        fromValue: res.from,
        toValue: res.next,
        userId,
      });
      outbox.push({
        type: 'ticket.updated',
        projectId: t.projectId,
        ticketId: t.id,
        data: { applyState: res.next },
      });
      return;
    }
    if (a.kind === 'release' && t.status === 'done') {
      // 10 8.6절 승격: 티켓의 status·waitingFor는 바꾸지 않고, 승인되면 번들 업로드 없는 `deploy` 작업만 등록한다.
      if (decision === 'approve') {
        enqueueJob(r, {
          projectId: t.projectId,
          ticketId: t.id,
          kind: 'deploy',
          resource: 'other',
          payload: { promotion: { approvalId: a.id } },
        });
        this.core.systemComment(
          r,
          t.id,
          `승격(${a.track ?? '-'})을 승인했습니다. Play에 반영합니다.`,
          'progress',
          {
            event: 'promotion_approved',
          },
        );
      } else {
        this.core.systemComment(
          r,
          t.id,
          `승격 요청을 반려했습니다.${reason ? ` 사유: ${reason}` : ''}`,
          'note',
          { event: 'promotion_rejected' },
        );
      }
      outbox.push({ type: 'release.updated', projectId: t.projectId, ticketId: t.id, data: {} });
      return;
    }
    const event =
      a.kind === 'spec'
        ? decision === 'approve'
          ? ({ type: 'spec_approve' } as const)
          : ({ type: 'spec_reject', note: reason } as const)
        : decision === 'approve'
          ? ({ type: 'release_approve' } as const)
          : ({ type: 'release_reject', note: reason } as const);
    const res = this.core.applyTransition(r, t, event, ctx, { userId, outbox });
    // 05 4절: spec 승인(→ `planning`)·반려(→ `spec_writing`) 뒤 다음 단계 작업을 등록한다.
    if (a.kind === 'spec' && res.row.waitingFor === 'none') this.core.ensureJob(r, res.row);
  }

  // ---------------- 첨부 ----------------

  addDescriptionAttachments(ref: string, files: IncomingFile[], userId: string): AttachmentDto[] {
    const { ticket, project } = this.core.writableTicket(ref);
    if (files.length === 0) {
      throw svcError('validation_failed', '첨부할 파일이 없습니다.', {
        details: [{ path: 'files', message: '필수' }],
      });
    }
    this.tickets.store.validate(files, countAttachmentsOf(this.repo, ticket.id, null));
    const saved = this.tickets.store.save(project.slug, files);
    try {
      const rows = this.core.tx((r) => {
        const out = saved.map((s) => createAttachment(r, { ticketId: ticket.id, ...s }));
        appendTicketEvent(r, {
          ticketId: ticket.id,
          kind: 'field',
          actor: 'human',
          event: 'attachments',
          toValue: `+${out.length}`,
          userId,
        });
        updateTicket(r, ticket.id, {});
        return out;
      });
      this.core.bus.publish({
        type: 'ticket.updated',
        projectId: ticket.projectId,
        ticketId: ticket.id,
        data: { fields: ['attachments'] },
      });
      return rows.map(attachmentDto);
    } catch (e) {
      this.tickets.store.remove(saved.map((s) => s.storedPath));
      throw e;
    }
  }

  /** 다운로드용 파일. 이미지는 머리 바이트가 확장자와 맞을 때만 화면에 직접 표시한다(SEC-14). */
  attachmentContent(id: string): {
    abs: string;
    fileName: string;
    mimeType: string;
    inline: boolean;
    size: number;
  } {
    const a = this.requireAttachment(id);
    this.core.resolveTicket(a.ticketId);
    const abs = this.tickets.store.resolveStored(a.storedPath);
    if (!abs || !fs.existsSync(abs)) throw svcError('file_missing', '파일을 찾을 수 없습니다.');
    const ext = path.extname(a.fileName).slice(1).toLowerCase();
    let inline = false;
    if ((IMAGE_EXTENSIONS as readonly string[]).includes(ext)) {
      const fd = fs.openSync(abs, 'r');
      try {
        const head = Buffer.alloc(16);
        const n = fs.readSync(fd, head, 0, 16, 0);
        inline = looksLikeImage(ext, head.subarray(0, n));
      } finally {
        fs.closeSync(fd);
      }
    }
    return { abs, fileName: a.fileName, mimeType: a.mimeType, inline, size: a.sizeBytes };
  }

  private requireAttachment(id: string): AttachmentRow {
    const a = getAttachment(this.repo, id);
    if (!a || a.deletedAt !== null) throw svcError('not_found', '첨부를 찾을 수 없습니다.');
    return a;
  }

  /** 관리자의 설명·`note` 첨부만 지운다(30일 뒤 파일 삭제). */
  deleteAttachment(id: string): void {
    const a = this.requireAttachment(id);
    this.core.writableTicket(a.ticketId);
    if (a.commentId !== null) {
      const c = getComment(this.repo, a.commentId);
      if (!c || c.author !== 'admin' || c.kind !== 'note' || c.deletedAt !== null) {
        throw svcError('not_editable', '관리자의 설명·일반 코멘트 첨부만 지울 수 있습니다.');
      }
    }
    softDeleteAttachment(this.repo, a.id);
  }
}

function listCommentAttachments(r: RepoDeps, commentId: string): AttachmentRow[] {
  return listAttachmentsOfComments(r, [commentId]);
}
