import { and, asc, desc, eq, lt, sql } from 'drizzle-orm';
import { approvalDocuments, approvals, decisionRequests } from '../schema/index.js';
import type { RepoDeps } from './deps.js';

// 07 3.5절: 질문(decision_requests)·승인(approvals). 한 티켓의 미해결 질문과 미해결 승인 요청은 합쳐서 1건이다.

export type DecisionRequestRow = typeof decisionRequests.$inferSelect;
export type ApprovalRow = typeof approvals.$inferSelect;

export class UnresolvedRequestError extends Error {
  constructor(readonly ticketId: string) {
    super(`티켓에 이미 미해결 질문 또는 승인 요청이 있습니다: ${ticketId}`);
    this.name = 'UnresolvedRequestError';
  }
}

type Tx = Parameters<Parameters<RepoDeps['db']['transaction']>[0]>[0];

function unresolvedCount(tx: Tx, ticketId: string): number {
  const q = tx
    .select({ c: sql<number>`count(*)` })
    .from(decisionRequests)
    .where(and(eq(decisionRequests.ticketId, ticketId), eq(decisionRequests.state, 'open')))
    .get()!.c;
  const a = tx
    .select({ c: sql<number>`count(*)` })
    .from(approvals)
    .where(and(eq(approvals.ticketId, ticketId), eq(approvals.state, 'pending')))
    .get()!.c;
  return q + a;
}

export interface DecisionOption {
  no: number;
  text: string;
  recommended?: boolean;
}

export interface CreateDecisionRequestInput {
  ticketId: string;
  questionCommentId: string;
  runId?: string | null;
  mode: DecisionRequestRow['mode'];
  stage: string;
  summary: string;
  options: DecisionOption[];
}

export function createDecisionRequest(
  deps: RepoDeps,
  input: CreateDecisionRequestInput,
): DecisionRequestRow {
  return deps.db.transaction((tx) => {
    if (unresolvedCount(tx, input.ticketId) > 0) throw new UnresolvedRequestError(input.ticketId);
    return tx
      .insert(decisionRequests)
      .values({
        id: deps.ids.next(),
        ticketId: input.ticketId,
        questionCommentId: input.questionCommentId,
        runId: input.runId ?? null,
        mode: input.mode,
        stage: input.stage,
        summary: input.summary,
        optionsJson: JSON.stringify(input.options),
        createdAt: deps.clock.now(),
      })
      .returning()
      .get();
  });
}

export function getOpenDecisionRequest(deps: RepoDeps, ticketId: string) {
  return deps.db
    .select()
    .from(decisionRequests)
    .where(and(eq(decisionRequests.ticketId, ticketId), eq(decisionRequests.state, 'open')))
    .get();
}

/** 첫 답변만 유효하다(`state='open'` 조건의 변경 행 수 1). */
export function answerDecisionRequest(
  deps: RepoDeps,
  id: string,
  input: { answerCommentId: string; selectedOption?: number | null },
): boolean {
  return (
    deps.db
      .update(decisionRequests)
      .set({
        state: 'answered',
        answerCommentId: input.answerCommentId,
        selectedOption: input.selectedOption ?? null,
        answeredAt: deps.clock.now(),
      })
      .where(and(eq(decisionRequests.id, id), eq(decisionRequests.state, 'open')))
      .run().changes === 1
  );
}

/** "일시정지"를 고르면 모드를 `pause`로 바꾼다. */
export function setDecisionMode(
  deps: RepoDeps,
  id: string,
  mode: DecisionRequestRow['mode'],
): boolean {
  return (
    deps.db
      .update(decisionRequests)
      .set({ mode })
      .where(and(eq(decisionRequests.id, id), eq(decisionRequests.state, 'open')))
      .run().changes === 1
  );
}

export function markDecisionCommitted(deps: RepoDeps, id: string, sha: string): void {
  deps.db
    .update(decisionRequests)
    .set({ decisionCommitSha: sha })
    .where(eq(decisionRequests.id, id))
    .run();
}

export function expireDecisionRequest(deps: RepoDeps, id: string): boolean {
  return (
    deps.db
      .update(decisionRequests)
      .set({ state: 'expired' })
      .where(and(eq(decisionRequests.id, id), eq(decisionRequests.state, 'open')))
      .run().changes === 1
  );
}

// ---- 승인 ----

export interface CreateApprovalInput {
  ticketId: string;
  kind: ApprovalRow['kind'];
  requestCommentId: string;
  commitSha: string;
  baseCommitSha?: string | null;
  criteria?: string[] | null;
  returnStatus?: ApprovalRow['returnStatus'];
  versionName?: string | null;
  artifactSha256?: string | null;
  track?: ApprovalRow['track'];
  userFraction?: number | null;
  documents?: { path: string; blobSha: string | null }[];
}

export function createApproval(deps: RepoDeps, input: CreateApprovalInput): ApprovalRow {
  return deps.db.transaction((tx) => {
    if (unresolvedCount(tx, input.ticketId) > 0) throw new UnresolvedRequestError(input.ticketId);
    const row = tx
      .insert(approvals)
      .values({
        id: deps.ids.next(),
        ticketId: input.ticketId,
        kind: input.kind,
        requestCommentId: input.requestCommentId,
        commitSha: input.commitSha,
        baseCommitSha: input.baseCommitSha ?? null,
        criteriaJson: input.criteria ? JSON.stringify(input.criteria) : null,
        returnStatus: input.returnStatus ?? null,
        versionName: input.versionName ?? null,
        artifactSha256: input.artifactSha256 ?? null,
        track: input.track ?? null,
        userFraction: input.userFraction ?? null,
        createdAt: deps.clock.now(),
      })
      .returning()
      .get();
    for (const d of input.documents ?? []) {
      tx.insert(approvalDocuments)
        .values({ approvalId: row.id, path: d.path, blobSha: d.blobSha })
        .run();
    }
    return row;
  });
}

export function getPendingApproval(deps: RepoDeps, ticketId: string): ApprovalRow | undefined {
  return deps.db
    .select()
    .from(approvals)
    .where(and(eq(approvals.ticketId, ticketId), eq(approvals.state, 'pending')))
    .get();
}

export function listApprovals(deps: RepoDeps, ticketId: string, kind?: ApprovalRow['kind']) {
  const where = kind
    ? and(eq(approvals.ticketId, ticketId), eq(approvals.kind, kind))
    : eq(approvals.ticketId, ticketId);
  return deps.db
    .select()
    .from(approvals)
    .where(where)
    .orderBy(desc(approvals.createdAt), desc(approvals.id))
    .all();
}

export function listApprovalDocuments(deps: RepoDeps, approvalId: string) {
  return deps.db
    .select()
    .from(approvalDocuments)
    .where(eq(approvalDocuments.approvalId, approvalId))
    .orderBy(asc(approvalDocuments.path))
    .all();
}

/** 첫 승인·거부만 유효하다(`state='pending'` 조건의 변경 행 수 1). */
export function decideApproval(
  deps: RepoDeps,
  id: string,
  input: {
    state: 'approved' | 'rejected';
    decisionCommentId?: string | null;
    decidedBy?: string | null;
  },
): boolean {
  return (
    deps.db
      .update(approvals)
      .set({
        state: input.state,
        decisionCommentId: input.decisionCommentId ?? null,
        decidedBy: input.decidedBy ?? null,
        decidedAt: deps.clock.now(),
      })
      .where(and(eq(approvals.id, id), eq(approvals.state, 'pending')))
      .run().changes === 1
  );
}

/** 대기·승인된 기록을 `expired`로 바꾼다(spec 다시 작성 등, 05 9.4절). 바뀐 행 수를 돌려 준다. */
export function expireApprovals(
  deps: RepoDeps,
  ticketId: string,
  reason: string,
  kind?: ApprovalRow['kind'],
): number {
  const base = and(
    eq(approvals.ticketId, ticketId),
    sql`${approvals.state} IN ('pending','approved')`,
  );
  return deps.db
    .update(approvals)
    .set({ state: 'expired', expiredReason: reason })
    .where(kind ? and(base, eq(approvals.kind, kind)) : base)
    .run().changes;
}

/** `planning`·`merging`·`deploying` 진입 검사: `approved`만 인정한다. */
export function hasApproved(deps: RepoDeps, ticketId: string, kind: ApprovalRow['kind']): boolean {
  return (
    deps.db
      .select({ id: approvals.id })
      .from(approvals)
      .where(
        and(
          eq(approvals.ticketId, ticketId),
          eq(approvals.kind, kind),
          eq(approvals.state, 'approved'),
        ),
      )
      .get() !== undefined
  );
}

export function getDecisionRequest(deps: RepoDeps, id: string): DecisionRequestRow | undefined {
  return deps.db.select().from(decisionRequests).where(eq(decisionRequests.id, id)).get();
}

export function getApproval(deps: RepoDeps, id: string): ApprovalRow | undefined {
  return deps.db.select().from(approvals).where(eq(approvals.id, id)).get();
}

/** 이 코멘트가 질문·답변인 요청 */
export function findDecisionByComment(deps: RepoDeps, commentIds: string[]): DecisionRequestRow[] {
  if (commentIds.length === 0) return [];
  return deps.db
    .select()
    .from(decisionRequests)
    .where(
      sql`${decisionRequests.questionCommentId} IN (${sql.join(
        commentIds.map((c) => sql`${c}`),
        sql`, `,
      )}) OR ${decisionRequests.answerCommentId} IN (${sql.join(
        commentIds.map((c) => sql`${c}`),
        sql`, `,
      )})`,
    )
    .all();
}

export function findApprovalByComment(deps: RepoDeps, commentIds: string[]): ApprovalRow[] {
  if (commentIds.length === 0) return [];
  return deps.db
    .select()
    .from(approvals)
    .where(
      sql`${approvals.requestCommentId} IN (${sql.join(
        commentIds.map((c) => sql`${c}`),
        sql`, `,
      )}) OR ${approvals.decisionCommentId} IN (${sql.join(
        commentIds.map((c) => sql`${c}`),
        sql`, `,
      )})`,
    )
    .all();
}

export function getLatestDecisionRequest(
  deps: RepoDeps,
  ticketId: string,
): DecisionRequestRow | undefined {
  return deps.db
    .select()
    .from(decisionRequests)
    .where(eq(decisionRequests.ticketId, ticketId))
    .orderBy(desc(decisionRequests.createdAt), desc(decisionRequests.id))
    .limit(1)
    .get();
}

/** `before` 이전에 생겨 아직 열려 있는 질문·승인 요청(24시간 재알림, 04 11.2절) */
export function listUnresolvedRequestsBefore(
  deps: RepoDeps,
  before: number,
): { kind: 'question' | 'approval'; id: string; ticketId: string; createdAt: number }[] {
  const q = deps.db
    .select({
      id: decisionRequests.id,
      ticketId: decisionRequests.ticketId,
      createdAt: decisionRequests.createdAt,
    })
    .from(decisionRequests)
    .where(and(eq(decisionRequests.state, 'open'), lt(decisionRequests.createdAt, before)))
    .all()
    .map((r) => ({ kind: 'question' as const, ...r }));
  const a = deps.db
    .select({
      id: approvals.id,
      ticketId: approvals.ticketId,
      createdAt: approvals.createdAt,
    })
    .from(approvals)
    .where(and(eq(approvals.state, 'pending'), lt(approvals.createdAt, before)))
    .all()
    .map((r) => ({ kind: 'approval' as const, ...r }));
  return [...q, ...a];
}
