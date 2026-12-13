import { and, asc, eq, inArray, isNull, ne } from 'drizzle-orm';
import {
  gitCommits,
  specApprovals,
  specDocuments,
  specRevisions,
  ticketBranches,
  tickets,
} from '../schema/index.js';
import type { RepoDeps } from './deps.js';

// 07 3.7절: 브랜치·commit·spec 색인·개정·승인 기록.

export type TicketBranchRow = typeof ticketBranches.$inferSelect;
export type GitCommitRow = typeof gitCommits.$inferSelect;
export type SpecDocumentRow = typeof specDocuments.$inferSelect;
export type SpecApprovalRow = typeof specApprovals.$inferSelect;

export function upsertTicketBranch(
  deps: RepoDeps,
  input: Omit<typeof ticketBranches.$inferInsert, 'createdAt' | 'updatedAt'>,
): TicketBranchRow {
  const now = deps.clock.now();
  const { ticketId, ...rest } = input;
  return deps.db
    .insert(ticketBranches)
    .values({ ticketId, ...rest, createdAt: now, updatedAt: now })
    .onConflictDoUpdate({ target: ticketBranches.ticketId, set: { ...rest, updatedAt: now } })
    .returning()
    .get();
}

export function getTicketBranch(deps: RepoDeps, ticketId: string): TicketBranchRow | undefined {
  return deps.db.select().from(ticketBranches).where(eq(ticketBranches.ticketId, ticketId)).get();
}

export function updateTicketBranch(
  deps: RepoDeps,
  ticketId: string,
  patch: Partial<Omit<typeof ticketBranches.$inferInsert, 'ticketId' | 'createdAt' | 'updatedAt'>>,
): boolean {
  return (
    deps.db
      .update(ticketBranches)
      .set({ ...patch, updatedAt: deps.clock.now() })
      .where(eq(ticketBranches.ticketId, ticketId))
      .run().changes === 1
  );
}

/** commit 기록. 같은 (프로젝트, sha)가 있으면 연결 정보·기본 브랜치 여부·push 시각만 갱신한다. */
export function recordCommit(deps: RepoDeps, input: typeof gitCommits.$inferInsert): GitCommitRow {
  const { projectId, sha, ...rest } = input;
  return deps.db
    .insert(gitCommits)
    .values({ projectId, sha, ...rest })
    .onConflictDoUpdate({
      target: [gitCommits.projectId, gitCommits.sha],
      set: {
        ticketId: rest.ticketId ?? null,
        runId: rest.runId ?? null,
        linkSource: rest.linkSource ?? null,
        onDefaultBranch: rest.onDefaultBranch ?? 0,
        pushedAt: rest.pushedAt ?? null,
      },
    })
    .returning()
    .get();
}

/** 티켓 상세의 commit 목록: 해당 티켓과 하위 티켓의 commit. */
export function listTicketCommits(deps: RepoDeps, ticketId: string): GitCommitRow[] {
  const subs = deps.db
    .select({ id: tickets.id })
    .from(tickets)
    .where(eq(tickets.parentId, ticketId))
    .all();
  const ids = [ticketId, ...subs.map((s) => s.id)];
  return deps.db
    .select()
    .from(gitCommits)
    .where(inArray(gitCommits.ticketId, ids))
    .orderBy(asc(gitCommits.committedAt), asc(gitCommits.sha))
    .all();
}

export function upsertSpecDocument(
  deps: RepoDeps,
  input: Omit<typeof specDocuments.$inferInsert, 'updatedAt'>,
): SpecDocumentRow {
  const now = deps.clock.now();
  const { projectId, path, ...rest } = input;
  return deps.db
    .insert(specDocuments)
    .values({ projectId, path, ...rest, updatedAt: now })
    .onConflictDoUpdate({
      target: [specDocuments.projectId, specDocuments.path],
      set: { ...rest, updatedAt: now },
    })
    .returning()
    .get();
}

export function listSpecDocuments(deps: RepoDeps, projectId: string): SpecDocumentRow[] {
  return deps.db
    .select()
    .from(specDocuments)
    .where(and(eq(specDocuments.projectId, projectId), isNull(specDocuments.deletedAt)))
    .orderBy(asc(specDocuments.path))
    .all();
}

/** (commit, 경로) 1행. 부모 `git_commits` 행이 먼저 있어야 한다. */
export function addSpecRevision(
  deps: RepoDeps,
  input: Omit<typeof specRevisions.$inferInsert, 'createdAt'>,
): void {
  deps.db
    .insert(specRevisions)
    .values({ ...input, createdAt: deps.clock.now() })
    .run();
}

export function listSpecRevisions(deps: RepoDeps, projectId: string, path: string) {
  return deps.db
    .select()
    .from(specRevisions)
    .where(and(eq(specRevisions.projectId, projectId), eq(specRevisions.path, path)))
    .orderBy(asc(specRevisions.createdAt), asc(specRevisions.commitSha))
    .all();
}

export function addSpecApproval(
  deps: RepoDeps,
  input: Omit<typeof specApprovals.$inferInsert, 'id' | 'createdAt' | 'supersededAt'>,
): SpecApprovalRow {
  return deps.db
    .insert(specApprovals)
    .values({ ...input, id: deps.ids.next(), createdAt: deps.clock.now() })
    .returning()
    .get();
}

/** 경로의 유효 승인 중 `keepBlobSha`가 아닌 것에 `superseded_at`을 기록한다(기본 브랜치 내용이 바뀜). */
export function supersedeSpecApprovals(
  deps: RepoDeps,
  projectId: string,
  path: string,
  keepBlobSha?: string | null,
): number {
  const live = and(
    eq(specApprovals.projectId, projectId),
    eq(specApprovals.path, path),
    isNull(specApprovals.supersededAt),
  );
  return deps.db
    .update(specApprovals)
    .set({ supersededAt: deps.clock.now() })
    .where(keepBlobSha ? and(live, ne(specApprovals.blobSha, keepBlobSha)) : live)
    .run().changes;
}

export function listLiveSpecApprovals(
  deps: RepoDeps,
  projectId: string,
  path: string,
): SpecApprovalRow[] {
  return deps.db
    .select()
    .from(specApprovals)
    .where(
      and(
        eq(specApprovals.projectId, projectId),
        eq(specApprovals.path, path),
        isNull(specApprovals.supersededAt),
      ),
    )
    .all();
}

/** 프로젝트의 티켓 브랜치(worktree 경로 포함) 중 정리되지 않은 것(`active`·`preserved`) */
export function listLiveBranchesByProject(
  deps: RepoDeps,
  projectId: string,
): (TicketBranchRow & { ticketKey: string })[] {
  return deps.db
    .select({ b: ticketBranches, ticketKey: tickets.key })
    .from(ticketBranches)
    .innerJoin(tickets, eq(tickets.id, ticketBranches.ticketId))
    .where(
      and(eq(tickets.projectId, projectId), inArray(ticketBranches.state, ['active', 'preserved'])),
    )
    .all()
    .map((r) => ({ ...r.b, ticketKey: r.ticketKey }));
}

/** 아직 무효화되지 않은 승인 기록(경로+blob 기준 승인 상태 판정용, 06 8.1절) */
export function listActiveSpecApprovals(deps: RepoDeps, projectId: string): SpecApprovalRow[] {
  return deps.db
    .select()
    .from(specApprovals)
    .where(and(eq(specApprovals.projectId, projectId), isNull(specApprovals.supersededAt)))
    .all();
}
