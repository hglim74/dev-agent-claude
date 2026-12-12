import type { FastifyRequest } from 'fastify';
import { ApiError } from '../errors.js';

// 11 4.1·4.2절 SEC-10·SEC-12: `Host` 허용 목록(421), 상태를 바꾸는 요청의 `Origin` 일치(403).
// CORS 헤더는 보내지 않는다. 세션에 묶인 `X-CSRF-Token` 검사는 인증 단계(Step 11)에서 더한다.

export interface HostOriginPolicy {
  /** 허용하는 `Host`의 호스트 이름(포트 제외, 소문자) */
  allowedHosts: ReadonlySet<string>;
  /** 허용하는 `Origin`(스킴+호스트+포트, 경로 없음) */
  allowedOrigins: ReadonlySet<string>;
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);
const SAFE_METHODS = new Set(['GET', 'HEAD']);

/** `Host` 헤더에서 포트를 뗀 호스트 이름을 소문자로 돌려 준다. 형식이 이상하면 null. */
export function hostnameOf(hostHeader: string | undefined): string | null {
  if (hostHeader === undefined || hostHeader === '' || /[\s/@\\?#]/.test(hostHeader)) return null;
  try {
    return new URL(`http://${hostHeader}`).hostname.toLowerCase();
  } catch {
    return null;
  }
}

export function policyFromPublicOrigin(
  publicOrigin: string,
  extra: { hosts?: string[]; origins?: string[] } = {},
): HostOriginPolicy {
  const u = new URL(publicOrigin);
  return {
    allowedHosts: new Set([u.hostname.toLowerCase(), ...(extra.hosts ?? [])]),
    allowedOrigins: new Set([u.origin, ...(extra.origins ?? [])]),
  };
}

/**
 * `Host`가 허용 값이 아니면 `421 host_not_allowed`.
 * `/healthz`는 같은 호스트의 감시(`devserver-monitor`)가 `127.0.0.1`로 부르므로 루프백 이름도 허용한다.
 */
export function assertHostAllowed(
  policy: HostOriginPolicy,
  request: FastifyRequest,
  path: string,
): void {
  const host = hostnameOf(request.headers.host);
  const ok =
    host !== null &&
    (policy.allowedHosts.has(host) || (path === '/healthz' && LOOPBACK_HOSTS.has(host)));
  if (!ok) throw new ApiError('host_not_allowed', '허용되지 않은 Host입니다.');
}

/** `GET`·`HEAD` 외의 요청은 `Origin`이 허용 값과 정확히 같아야 한다(없어도 거부). */
export function assertOriginAllowed(policy: HostOriginPolicy, request: FastifyRequest): void {
  if (SAFE_METHODS.has(request.method)) return;
  const origin = request.headers.origin;
  if (typeof origin !== 'string' || !policy.allowedOrigins.has(origin)) {
    throw new ApiError('csrf_failed', '요청 출처(Origin)가 허용되지 않습니다.');
  }
}

/**
 * 클라이언트 IP. `127.0.0.1`(또는 `::1`)의 프록시가 보낸 `CLIENT_IP_HEADER` 값만 믿는다(SEC-10).
 * 헤더가 여러 값이면 가장 오른쪽(프록시가 붙인) 값을 쓴다.
 */
export function clientIp(request: FastifyRequest, header: string): string {
  const peer = request.socket.remoteAddress ?? '';
  const fromProxy = peer === '127.0.0.1' || peer === '::1' || peer === '::ffff:127.0.0.1';
  if (!fromProxy) return peer;
  const raw = request.headers[header];
  const v = Array.isArray(raw) ? raw[raw.length - 1] : raw;
  const last = v?.split(',').pop()?.trim();
  return last !== undefined && last !== '' ? last : peer;
}
