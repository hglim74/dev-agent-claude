import { eq } from 'drizzle-orm';
import { serverState } from '../schema/index.js';
import type { RepoDeps } from './deps.js';

// 07 3.1절: updated_at은 같은 행의 직전 값보다 항상 크게 기록한다(12 1.5절의 ETag).

export function getServerState<T = unknown>(
  deps: RepoDeps,
  key: string,
): { value: T; updatedAt: number } | undefined {
  const row = deps.db.select().from(serverState).where(eq(serverState.key, key)).get();
  if (!row) return undefined;
  return { value: JSON.parse(row.valueJson) as T, updatedAt: row.updatedAt };
}

export function setServerState(deps: RepoDeps, key: string, value: unknown): number {
  const prev = deps.db.select().from(serverState).where(eq(serverState.key, key)).get();
  const updatedAt = Math.max(deps.clock.now(), (prev?.updatedAt ?? 0) + 1);
  const valueJson = JSON.stringify(value);
  deps.db
    .insert(serverState)
    .values({ key, valueJson, updatedAt })
    .onConflictDoUpdate({ target: serverState.key, set: { valueJson, updatedAt } })
    .run();
  return updatedAt;
}

export function deleteServerState(deps: RepoDeps, key: string): void {
  deps.db.delete(serverState).where(eq(serverState.key, key)).run();
}
