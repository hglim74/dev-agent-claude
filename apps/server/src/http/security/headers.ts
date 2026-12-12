import type { FastifyReply } from 'fastify';

// 11 4.2절 SEC-14: 응답 헤더. API 응답은 `Cache-Control: no-store`.

export const CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";

export const HSTS = 'max-age=31536000';

export interface SecurityHeaderOptions {
  /** HTTPS 공개 주소일 때만 HSTS를 보낸다(개발 모드 `http://localhost`는 제외). */
  hsts: boolean;
}

export function applySecurityHeaders(
  reply: FastifyReply,
  path: string,
  o: SecurityHeaderOptions,
): void {
  void reply.header('Content-Security-Policy', CSP);
  void reply.header('X-Content-Type-Options', 'nosniff');
  void reply.header('Referrer-Policy', 'no-referrer');
  if (o.hsts) void reply.header('Strict-Transport-Security', HSTS);
  if (path === '/api' || path.startsWith('/api/') || path === '/healthz') {
    void reply.header('Cache-Control', 'no-store');
  }
}
