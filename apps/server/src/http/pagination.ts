import { createHash } from 'node:crypto';
import { z } from 'zod';
import { ApiError, parseWith } from './errors.js';

// 12 1.4절: `?limit=50&cursor=<불투명 문자열>` → `{ items, nextCursor }`. 기본 50, 최대 200.
// 커서는 정렬 키와 ID를 담고, 같은 필터·정렬(fingerprint)에서만 유효하다.

export const DEFAULT_PAGE_LIMIT = 50;
export const MAX_PAGE_LIMIT = 200;

const querySchema = z.object({
  limit: z.coerce.number().int().min(1).max(MAX_PAGE_LIMIT).optional(),
  cursor: z.string().min(1).max(1024).optional(),
});

export interface PageParams {
  limit: number;
  cursor: string | undefined;
}

/** `limit`·`cursor`만 읽는다(다른 쿼리 키는 엔드포인트가 따로 검증). 범위 밖은 `400 validation_failed`. */
export function parsePageQuery(query: unknown, defaultLimit = DEFAULT_PAGE_LIMIT): PageParams {
  const q = (query ?? {}) as Record<string, unknown>;
  const parsed = parseWith(querySchema, { limit: q.limit, cursor: q.cursor });
  return { limit: parsed.limit ?? defaultLimit, cursor: parsed.cursor };
}

export interface CursorPosition {
  /** 정렬 키 값(시각·우선순위 등 문자열/숫자) */
  sort: string | number;
  id: string;
}

/** 필터·정렬 조건을 지문으로 만든다. 조건이 다르면 `invalid_cursor`. */
export function cursorFingerprint(parts: Record<string, unknown>): string {
  const keys = Object.keys(parts).sort();
  const canonical = JSON.stringify(keys.map((k) => [k, parts[k] ?? null]));
  return createHash('sha256').update(canonical).digest('hex').slice(0, 12);
}

export function encodeCursor(pos: CursorPosition, fingerprint: string): string {
  return Buffer.from(JSON.stringify({ s: pos.sort, i: pos.id, f: fingerprint }), 'utf8').toString(
    'base64url',
  );
}

function invalidCursor(): ApiError {
  return new ApiError('invalid_cursor', '커서가 올바르지 않거나 다른 조건에서 만들어졌습니다.');
}

export function decodeCursor(cursor: string, fingerprint: string): CursorPosition {
  try {
    const raw = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as {
      s?: unknown;
      i?: unknown;
      f?: unknown;
    };
    const sortOk =
      typeof raw.s === 'string' || (typeof raw.s === 'number' && Number.isFinite(raw.s));
    if (!sortOk || typeof raw.i !== 'string' || raw.f !== fingerprint) throw invalidCursor();
    return { sort: raw.s as string | number, id: raw.i };
  } catch (e) {
    throw e instanceof ApiError ? e : invalidCursor();
  }
}

export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}

/**
 * 저장소에서 `limit + 1`건을 읽어 오면 다음 쪽 여부를 알 수 있다.
 * `position`은 항목의 정렬 키와 ID를 돌려 주는 함수다.
 */
export function buildPage<T>(
  rows: T[],
  limit: number,
  fingerprint: string,
  position: (row: T) => CursorPosition,
): Page<T> {
  if (rows.length <= limit) return { items: rows, nextCursor: null };
  const items = rows.slice(0, limit);
  const last = items[items.length - 1];
  return { items, nextCursor: last ? encodeCursor(position(last), fingerprint) : null };
}
