import { and, eq, isNull } from 'drizzle-orm';
import { idempotencyKeys } from '../schema/index.js';
import type { RepoDeps } from './deps.js';

// 12 1.6절·07 3.1절: `(userId, key)`별로 메서드·경로·본문 해시와 응답을 24시간 저장한다.

export const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;

export type IdempotencyClaim =
  | { kind: 'new' }
  | { kind: 'replay'; statusCode: number; body: string }
  | { kind: 'mismatch' }
  | { kind: 'in_progress' };

export interface IdempotencyKeyInput {
  userId: string;
  key: string;
  method: string;
  path: string;
  bodyHash: string;
}

/**
 * 키를 선점한다. 처음이면 `status_code=NULL`(처리 중) 행을 만들고 `new`를 돌려 준다.
 * 24시간이 지난 행은 없는 것으로 보고 새로 만든다.
 */
export function claimIdempotencyKey(deps: RepoDeps, input: IdempotencyKeyInput): IdempotencyClaim {
  return deps.db.transaction((tx) => {
    const now = deps.clock.now();
    const existing = tx
      .select()
      .from(idempotencyKeys)
      .where(and(eq(idempotencyKeys.userId, input.userId), eq(idempotencyKeys.key, input.key)))
      .get();
    if (existing && now - existing.createdAt >= IDEMPOTENCY_TTL_MS) {
      tx.delete(idempotencyKeys)
        .where(and(eq(idempotencyKeys.userId, input.userId), eq(idempotencyKeys.key, input.key)))
        .run();
    } else if (existing) {
      if (
        existing.method !== input.method ||
        existing.path !== input.path ||
        existing.bodyHash !== input.bodyHash
      ) {
        return { kind: 'mismatch' };
      }
      if (existing.statusCode === null) return { kind: 'in_progress' };
      return { kind: 'replay', statusCode: existing.statusCode, body: existing.responseJson ?? '' };
    }
    tx.insert(idempotencyKeys)
      .values({
        userId: input.userId,
        key: input.key,
        method: input.method,
        path: input.path,
        bodyHash: input.bodyHash,
        createdAt: now,
      })
      .run();
    return { kind: 'new' };
  });
}

/** 첫 요청의 응답(상태 코드·본문)을 저장한다. */
export function completeIdempotencyKey(
  deps: RepoDeps,
  userId: string,
  key: string,
  statusCode: number,
  body: string,
): void {
  deps.db
    .update(idempotencyKeys)
    .set({ statusCode, responseJson: body })
    .where(and(eq(idempotencyKeys.userId, userId), eq(idempotencyKeys.key, key)))
    .run();
}

/** 권한·검증 실패(4xx)나 중단된 요청은 저장하지 않는다. 처리 중 행만 지운다. */
export function releaseIdempotencyKey(deps: RepoDeps, userId: string, key: string): void {
  deps.db
    .delete(idempotencyKeys)
    .where(
      and(
        eq(idempotencyKeys.userId, userId),
        eq(idempotencyKeys.key, key),
        // 완료된 행은 지우지 않는다.
        isNull(idempotencyKeys.statusCode),
      ),
    )
    .run();
}
