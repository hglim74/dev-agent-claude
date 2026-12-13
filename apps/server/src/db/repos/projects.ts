import { and, eq, ne, sql } from 'drizzle-orm';
import type { ProjectCreatedVia, ProjectStack, ProjectStatus } from '@devserver/shared';
import { projects, tickets } from '../schema/index.js';
import type { RepoDeps } from './deps.js';

export type ProjectRow = typeof projects.$inferSelect;

export interface CreateProjectInput {
  slug: string;
  ticketPrefix: string;
  name: string;
  description?: string;
  stack: ProjectStack;
  folderPath: string;
  status?: ProjectStatus;
  createdVia: ProjectCreatedVia;
  isSystem?: boolean;
  originUrl?: string | null;
  githubOwner?: string | null;
  githubRepo?: string | null;
}

export function createProject(deps: RepoDeps, input: CreateProjectInput): ProjectRow {
  const now = deps.clock.now();
  return deps.db
    .insert(projects)
    .values({
      id: deps.ids.next(),
      slug: input.slug,
      ticketPrefix: input.ticketPrefix,
      name: input.name,
      description: input.description ?? '',
      stack: input.stack,
      folderPath: input.folderPath,
      status: input.status ?? 'setup',
      createdVia: input.createdVia,
      isSystem: input.isSystem ? 1 : 0,
      originUrl: input.originUrl ?? null,
      githubOwner: input.githubOwner ?? null,
      githubRepo: input.githubRepo ?? null,
      lastActivityAt: now,
      createdAt: now,
      updatedAt: now,
    })
    .returning()
    .get();
}

export function getProject(deps: RepoDeps, id: string): ProjectRow | undefined {
  return deps.db.select().from(projects).where(eq(projects.id, id)).get();
}

/** slug는 slug_released=0인 행에서만 유일하므로 재사용된 slug는 현재 쓰는 행을 돌려준다. */
export function findProjectBySlug(deps: RepoDeps, slug: string): ProjectRow | undefined {
  return deps.db
    .select()
    .from(projects)
    .where(and(eq(projects.slug, slug), eq(projects.slugReleased, 0)))
    .get();
}

export function listProjects(
  deps: RepoDeps,
  opts: { includeDeleted?: boolean } = {},
): ProjectRow[] {
  const q = deps.db.select().from(projects);
  return (opts.includeDeleted ? q : q.where(ne(projects.status, 'deleted')))
    .orderBy(projects.createdAt, projects.id)
    .all();
}

export function updateProjectStatus(deps: RepoDeps, id: string, status: ProjectStatus): void {
  const now = deps.clock.now();
  deps.db
    .update(projects)
    .set({
      status,
      updatedAt: now,
      archivedAt: status === 'archived' ? now : null,
      deletedAt: status === 'deleted' ? now : null,
    })
    .where(eq(projects.id, id))
    .run();
}

/** setup 단계에서 취소하면 slug·접두어를 다시 쓸 수 있게 놓는다. */
export function releaseSlug(deps: RepoDeps, id: string): void {
  deps.db
    .update(projects)
    .set({ slugReleased: 1, updatedAt: deps.clock.now() })
    .where(eq(projects.id, id))
    .run();
}

export function touchProjectActivity(deps: RepoDeps, id: string): void {
  const now = deps.clock.now();
  deps.db
    .update(projects)
    .set({ lastActivityAt: now, updatedAt: now })
    .where(eq(projects.id, id))
    .run();
}

export interface UpdateProjectInfoInput {
  name?: string;
  description?: string;
  stack?: ProjectStack;
}

/** 표시 이름·설명·스택만 바꾼다(FR-PRJ-4). `updated_at`은 직전 값보다 항상 커야 한다(12 1.5절). */
export function updateProjectInfo(
  deps: RepoDeps,
  id: string,
  input: UpdateProjectInfoInput,
): ProjectRow | undefined {
  const prev = getProject(deps, id);
  if (!prev) return undefined;
  const now = deps.clock.now();
  return deps.db
    .update(projects)
    .set({
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.description !== undefined ? { description: input.description } : {}),
      ...(input.stack !== undefined ? { stack: input.stack } : {}),
      updatedAt: now <= prev.updatedAt ? prev.updatedAt + 1 : now,
    })
    .where(eq(projects.id, id))
    .returning()
    .get();
}

/** 03 8.1절: 같은 경로의 일반 프로젝트를 기본 프로젝트로 바꾼다(slug·접두어·티켓은 유지). */
export function markProjectSystem(deps: RepoDeps, id: string, status: ProjectStatus): void {
  const now = deps.clock.now();
  deps.db
    .update(projects)
    .set({
      isSystem: 1,
      status,
      archivedAt: null,
      updatedAt: now,
    })
    .where(eq(projects.id, id))
    .run();
}

export function getSystemProject(deps: RepoDeps): ProjectRow | undefined {
  return deps.db.select().from(projects).where(eq(projects.isSystem, 1)).get();
}

/** 삭제되지 않은 프로젝트 중 같은 폴더 경로를 쓰는 것 */
export function findProjectByFolder(deps: RepoDeps, folderPath: string): ProjectRow | undefined {
  return deps.db
    .select()
    .from(projects)
    .where(and(eq(projects.folderPath, folderPath), ne(projects.status, 'deleted')))
    .get();
}

export function saveProjectCheck(
  deps: RepoDeps,
  id: string,
  result: unknown,
  extra: { status?: ProjectStatus } = {},
): void {
  const now = deps.clock.now();
  const prev = getProject(deps, id);
  deps.db
    .update(projects)
    .set({
      checkResultJson: JSON.stringify(result),
      checkedAt: now,
      ...(extra.status ? { status: extra.status } : {}),
      updatedAt: prev && now <= prev.updatedAt ? prev.updatedAt + 1 : now,
    })
    .where(eq(projects.id, id))
    .run();
}

/** 삭제: 상태를 `deleted`로 바꾸고 slug·접두어는 `deleted` 행도 계속 쓰므로(FR-PRJ-1) 풀지 않는다. */
export function markProjectDeleted(deps: RepoDeps, id: string): void {
  updateProjectStatus(deps, id, 'deleted');
}

export interface ProjectTicketCounts {
  /** 종료(`done`·`canceled`)되지 않은 티켓 수 */
  open: number;
  /** 사람의 응답(답변·승인)을 기다리는 티켓 수 */
  waiting: number;
}

export function countProjectTickets(deps: RepoDeps, projectId: string): ProjectTicketCounts {
  const row = deps.db
    .select({
      open: sql<number>`coalesce(sum(case when ${tickets.status} not in ('done','canceled') then 1 else 0 end), 0)`,
      waiting: sql<number>`coalesce(sum(case when ${tickets.status} not in ('done','canceled') and ${tickets.waitingFor} in ('answer','approval') then 1 else 0 end), 0)`,
    })
    .from(tickets)
    .where(eq(tickets.projectId, projectId))
    .get();
  return { open: Number(row?.open ?? 0), waiting: Number(row?.waiting ?? 0) };
}

/** 접두어는 slug와 같은 규칙으로 유일하다(`slug_released=0`인 행) */
export function findProjectByPrefix(deps: RepoDeps, prefix: string): ProjectRow | undefined {
  return deps.db
    .select()
    .from(projects)
    .where(and(eq(projects.ticketPrefix, prefix), eq(projects.slugReleased, 0)))
    .get();
}

export function setProjectRemote(
  deps: RepoDeps,
  id: string,
  r: { originUrl: string; githubOwner: string | null; githubRepo: string | null },
): void {
  const prev = getProject(deps, id);
  const now = deps.clock.now();
  deps.db
    .update(projects)
    .set({
      originUrl: r.originUrl,
      githubOwner: r.githubOwner,
      githubRepo: r.githubRepo,
      updatedAt: prev && now <= prev.updatedAt ? prev.updatedAt + 1 : now,
    })
    .where(eq(projects.id, id))
    .run();
}

/** 외부 수정 감지 결과(06 10절): 마지막 동기화 commit·시각·실패 사유 */
export function setProjectSync(
  deps: RepoDeps,
  id: string,
  v: { lastSyncedCommit?: string | null; syncError: string | null },
): void {
  deps.db
    .update(projects)
    .set({
      syncedAt: deps.clock.now(),
      syncError: v.syncError,
      ...(v.lastSyncedCommit !== undefined ? { lastSyncedCommit: v.lastSyncedCommit } : {}),
    })
    .where(eq(projects.id, id))
    .run();
}
