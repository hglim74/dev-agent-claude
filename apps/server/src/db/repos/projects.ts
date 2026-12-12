import { and, eq, ne } from 'drizzle-orm';
import type { ProjectCreatedVia, ProjectStack, ProjectStatus } from '@devserver/shared';
import { projects } from '../schema/index.js';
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
