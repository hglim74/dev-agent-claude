import { eq } from 'drizzle-orm';
import { sql } from 'drizzle-orm';
import { users } from '../schema/index.js';
import type { RepoDeps } from './deps.js';

export type UserRow = typeof users.$inferSelect;

export function createUser(
  deps: RepoDeps,
  input: { username: string; passwordHash: string },
): UserRow {
  const now = deps.clock.now();
  return deps.db
    .insert(users)
    .values({
      id: deps.ids.next(),
      username: input.username,
      passwordHash: input.passwordHash,
      createdAt: now,
      updatedAt: now,
    })
    .returning()
    .get();
}

/** username은 대소문자를 구분하지 않는다(COLLATE NOCASE). */
export function findUserByUsername(deps: RepoDeps, username: string): UserRow | undefined {
  return deps.db
    .select()
    .from(users)
    .where(sql`${users.username} = ${username} COLLATE NOCASE`)
    .get();
}

export function getUser(deps: RepoDeps, id: string): UserRow | undefined {
  return deps.db.select().from(users).where(eq(users.id, id)).get();
}

export function setUserDisabled(deps: RepoDeps, id: string, disabled: boolean): void {
  const now = deps.clock.now();
  deps.db
    .update(users)
    .set({ disabledAt: disabled ? now : null, updatedAt: now })
    .where(eq(users.id, id))
    .run();
}
