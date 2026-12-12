import type { FastifyReply, FastifyRequest } from 'fastify';
import { ApiError } from './errors.js';

// 12 1.5절: 단건 GET이 `ETag`를 주고, `PATCH`·`DELETE`는 `If-Match`가 필수다.
// 헤더가 없으면 `428 precondition_required`, 다르면 `412 version_conflict` + `current`.

/** 값을 강한 ETag 형식(`"<값>"`)으로 만든다. */
export function makeEtag(value: string | number): string {
  return `"${String(value).replace(/"/g, '')}"`;
}

export function setEtag(reply: FastifyReply, value: string | number): void {
  void reply.header('ETag', makeEtag(value));
}

/** 따옴표와 약한 검증자 접두(`W/`)를 뗀 값 */
export function normalizeEtag(raw: string): string {
  let v = raw.trim();
  if (v.startsWith('W/')) v = v.slice(2);
  if (v.length >= 2 && v.startsWith('"') && v.endsWith('"')) v = v.slice(1, -1);
  return v;
}

/** `If-Match`의 값 목록(쉼표 구분)을 정규화해 돌려 준다. 없거나 비면 `428`. `*`는 허용하지 않는다. */
export function requireIfMatch(request: FastifyRequest): string[] {
  const header = request.headers['if-match'];
  const raw = Array.isArray(header) ? header.join(',') : header;
  if (raw === undefined || raw.trim() === '') {
    throw new ApiError('precondition_required', '수정하려면 If-Match 헤더가 필요합니다.');
  }
  const values = raw
    .split(',')
    .map(normalizeEtag)
    .filter((v) => v !== '');
  if (values.length === 0 || values.includes('*')) {
    throw new ApiError('precondition_required', '수정하려면 If-Match 헤더에 ETag 값이 필요합니다.');
  }
  return values;
}

/**
 * `If-Match`를 현재 ETag 값과 대조한다. 다르면 `412`와 최신 값(`current`)을 돌려 준다.
 * `current`는 호출자가 만든 최신 상태(예: `{ updatedAt }`)다.
 */
export function assertIfMatch(
  request: FastifyRequest,
  currentEtag: string | number,
  current: unknown,
): void {
  const values = requireIfMatch(request);
  const now = normalizeEtag(makeEtag(currentEtag));
  if (!values.includes(now)) {
    throw new ApiError(
      'version_conflict',
      '다른 곳에서 먼저 수정되었습니다. 최신 내용을 확인하세요.',
      {
        current,
      },
    );
  }
}

/** 새 `updatedAt`은 항상 직전 값보다 커야 한다(12 1.5절). */
export function nextUpdatedAt(now: number, previous: number | null | undefined): number {
  return previous !== null && previous !== undefined && now <= previous ? previous + 1 : now;
}
