import { and, eq, isNull } from 'drizzle-orm';
import type { TrashKind } from '@devserver/shared';
import { trashEntries } from '../schema/index.js';
import type { RepoDeps } from './deps.js';

// 07 3.2절 `trash_entries`: 휴지통으로 옮긴 폴더·worktree(30일 보관, 20절 정리기가 만료분을 지운다).

export type TrashEntryRow = typeof trashEntries.$inferSelect;
export const TRASH_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

export function addTrashEntry(
  deps: RepoDeps,
  input: { projectId: string; kind: TrashKind; originalPath: string; trashPath: string },
): TrashEntryRow {
  const now = deps.clock.now();
  return deps.db
    .insert(trashEntries)
    .values({
      id: deps.ids.next(),
      projectId: input.projectId,
      kind: input.kind,
      originalPath: input.originalPath,
      trashPath: input.trashPath,
      expiresAt: now + TRASH_RETENTION_MS,
      createdAt: now,
    })
    .returning()
    .get();
}

export function listTrashEntries(deps: RepoDeps, projectId: string): TrashEntryRow[] {
  return deps.db
    .select()
    .from(trashEntries)
    .where(and(eq(trashEntries.projectId, projectId), isNull(trashEntries.purgedAt)))
    .all();
}
