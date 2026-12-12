import { createHmac, timingSafeEqual } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import { ApiError } from '../errors.js';

// SEC-12: 세션에 묶인 `X-CSRF-Token`(HMAC). `Origin` 검사는 origin.ts가 한다.

export const CSRF_HEADER = 'x-csrf-token';

export function csrfTokenFor(secret: Buffer, sessionId: string): string {
  return createHmac('sha256', secret).update(`csrf:${sessionId}`).digest('base64url');
}

export function verifyCsrf(secret: Buffer, sessionId: string, presented: unknown): boolean {
  if (typeof presented !== 'string' || presented === '') return false;
  const want = Buffer.from(csrfTokenFor(secret, sessionId));
  const got = Buffer.from(presented);
  return want.length === got.length && timingSafeEqual(want, got);
}

export function assertCsrf(secret: Buffer, sessionId: string, request: FastifyRequest): void {
  if (!verifyCsrf(secret, sessionId, request.headers[CSRF_HEADER])) {
    throw new ApiError('csrf_failed', 'CSRF 토큰이 올바르지 않습니다.');
  }
}
