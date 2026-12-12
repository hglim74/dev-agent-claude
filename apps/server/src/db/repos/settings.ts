import { and, eq, isNull } from 'drizzle-orm';
import type { SettingScope } from '@devserver/shared';
import { settings } from '../schema/index.js';
import type { RepoDeps } from './deps.js';

// 07 3.4절: "상위 값 상속"은 행 삭제다. 코드 기본값은 저장하지 않는다.

export interface SettingTarget {
  scope: SettingScope;
  projectId?: string | null;
  ticketId?: string | null;
}

function whereTarget(t: SettingTarget, key: string) {
  const scopeCond =
    t.scope === 'global'
      ? and(eq(settings.scope, 'global'), isNull(settings.projectId), isNull(settings.ticketId))
      : t.scope === 'project'
        ? and(eq(settings.scope, 'project'), eq(settings.projectId, t.projectId ?? ''))
        : and(eq(settings.scope, 'ticket'), eq(settings.ticketId, t.ticketId ?? ''));
  return and(scopeCond, eq(settings.key, key));
}

export function getSetting<T = unknown>(
  deps: RepoDeps,
  target: SettingTarget,
  key: string,
): T | undefined {
  const row = deps.db.select().from(settings).where(whereTarget(target, key)).get();
  return row ? (JSON.parse(row.valueJson) as T) : undefined;
}

export function setSetting(
  deps: RepoDeps,
  target: SettingTarget,
  key: string,
  value: unknown,
  updatedBy: string | null = null,
): void {
  const valueJson = JSON.stringify(value);
  const now = deps.clock.now();
  deps.db.transaction((tx) => {
    const existing = tx.select().from(settings).where(whereTarget(target, key)).get();
    if (existing) {
      tx.update(settings)
        .set({ valueJson, updatedBy, updatedAt: now })
        .where(eq(settings.id, existing.id))
        .run();
    } else {
      tx.insert(settings)
        .values({
          id: deps.ids.next(),
          scope: target.scope,
          projectId: target.scope === 'project' ? (target.projectId ?? null) : null,
          ticketId: target.scope === 'ticket' ? (target.ticketId ?? null) : null,
          key,
          valueJson,
          updatedBy,
          updatedAt: now,
        })
        .run();
    }
  });
}

/** 값을 지워 상위 값 상속으로 되돌린다. */
export function clearSetting(deps: RepoDeps, target: SettingTarget, key: string): void {
  deps.db.delete(settings).where(whereTarget(target, key)).run();
}

export function listSettings(deps: RepoDeps, target: SettingTarget) {
  const cond =
    target.scope === 'global'
      ? and(eq(settings.scope, 'global'))
      : target.scope === 'project'
        ? and(eq(settings.scope, 'project'), eq(settings.projectId, target.projectId ?? ''))
        : and(eq(settings.scope, 'ticket'), eq(settings.ticketId, target.ticketId ?? ''));
  return deps.db.select().from(settings).where(cond).all();
}
