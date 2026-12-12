import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { ApiError, parseWith } from '../errors.js';
import { clientIp } from '../security/origin.js';
import { clearCookie, parseCookies, serializeCookie } from './cookies.js';
import {
  DEVICE_COOKIE,
  DEVICE_COOKIE_MS,
  SESSION_COOKIE,
  type AuthService,
  pathOf,
  type SessionContext,
} from './service.js';

// 12 1.2·3절. 인증·CSRF·요청 제한 훅과 `/auth/*` 엔드포인트.
// 라우트에 `config: { public: true }`를 주면 세션 없이 호출할 수 있다(로그인 계열뿐).

declare module 'fastify' {
  interface FastifyRequest {
    authSession: SessionContext;
  }
  interface FastifyInstance {
    authz: {
      service: AuthService;
      /** `재인증` 권한 라우트의 `preHandler`(SEC-8) */
      requireReauth: (request: FastifyRequest) => Promise<void>;
    };
  }
  interface FastifyContextConfig {
    public?: boolean;
  }
}

const SAFE = new Set(['GET', 'HEAD']);

const loginBody = z.object({
  username: z.string().min(1).max(200),
  password: z.string().min(1).max(1024),
});
const tokenBody = z.object({ challengeToken: z.string().min(1).max(200) });
// `code` 또는 `recoveryCode` 중 정확히 하나만 보낸다(둘 다 보내면 두 갈래 모두 strict라 거부).
const verifyBody = z.union([
  z.strictObject({ challengeToken: z.string().min(1).max(200), code: z.string().min(1).max(20) }),
  z.strictObject({
    challengeToken: z.string().min(1).max(200),
    recoveryCode: z.string().min(1).max(40),
  }),
]);
const reauthBody = z.object({
  password: z.string().min(1).max(1024),
  code: z.string().min(1).max(20),
});
const passwordBody = z.object({ newPassword: z.string().max(1024) });
const confirmBody = z.object({ code: z.string().min(1).max(20) });
const scopeQuery = z.object({ scope: z.enum(['others', 'all']) });

/** 공개가 아닌 라우트에서는 인증 훅이 항상 채운다. */
function sessionOf(request: FastifyRequest): SessionContext {
  return request.authSession;
}

export function registerAuth(
  api: FastifyInstance,
  service: AuthService,
  opts: { clientIpHeader: string },
): void {
  const ipOf = (r: FastifyRequest): string => clientIp(r, opts.clientIpHeader);
  api.decorateRequest('authSession', undefined as unknown as SessionContext);
  api.decorate('authz', {
    service,
    requireReauth: async (request: FastifyRequest): Promise<void> => {
      service.assertReauth(sessionOf(request), request, ipOf(request));
    },
  });

  // 1) 계정 없음 503 → 2) 세션(401) → 3) 분당 600회(429) → 4) CSRF 토큰(403)
  api.addHook('onRequest', async (request) => {
    service.assertSetup();
    if (request.routeOptions.config.public === true) return;
    const token = parseCookies(request.headers.cookie)[SESSION_COOKIE];
    const session = service.authenticate(token);
    request.authSession = session;
    request.userId = session.userId;
    service.rateLimit(session.id);
    if (!SAFE.has(request.method)) {
      try {
        service.assertCsrf(session, request);
      } catch (e) {
        service.audit('request.csrf_denied', 'denied', {
          userId: session.userId,
          ip: ipOf(request),
          targetType: 'request',
          targetId: `${request.method} ${pathOf(request.url)}`,
        });
        throw e;
      }
    }
  });

  const cookiesOf = (r: FastifyRequest): Record<string, string> => parseCookies(r.headers.cookie);
  const noContent = (reply: FastifyReply): FastifyReply => reply.code(204).send();

  api.post('/auth/login', { config: { public: true } }, async (request) => {
    const body = parseWith(loginBody, request.body);
    return service.login(
      { ...body, deviceToken: cookiesOf(request)[DEVICE_COOKIE] },
      ipOf(request),
    );
  });

  api.post('/auth/totp/enroll', { config: { public: true } }, async (request) => {
    const body = parseWith(tokenBody, request.body);
    return service.enroll(body.challengeToken, ipOf(request));
  });

  api.post('/auth/totp/verify', { config: { public: true } }, async (request, reply) => {
    const body = parseWith(verifyBody, request.body);
    const r = await service.verify(
      { ...body, deviceToken: cookiesOf(request)[DEVICE_COOKIE] },
      ipOf(request),
      request.headers['user-agent'],
    );
    const cookies = [serializeCookie(SESSION_COOKIE, r.sessionToken, r.sessionMaxAgeS)];
    if (r.deviceToken !== null) {
      cookies.push(serializeCookie(DEVICE_COOKIE, r.deviceToken, DEVICE_COOKIE_MS / 1000));
    }
    void reply.header('Set-Cookie', cookies);
    return { user: r.user, csrfToken: r.csrfToken, recoveryCodes: r.recoveryCodes };
  });

  api.get('/session', async (request) => {
    const s = sessionOf(request);
    return {
      user: { id: s.user.id, username: s.user.username, role: 'admin' as const },
      csrfToken: service.csrfToken(s.id),
      reauthUntil: service.reauthUntil(s.reauthAt),
    };
  });

  api.post('/auth/logout', async (request, reply) => {
    service.logout(sessionOf(request), ipOf(request));
    void reply.header('Set-Cookie', clearCookie(SESSION_COOKIE));
    return noContent(reply);
  });

  api.post('/auth/reauth', async (request) => {
    const body = parseWith(reauthBody, request.body);
    return service.reauth(sessionOf(request), body, ipOf(request));
  });

  api.get('/auth/sessions', async (request) => ({
    items: service.listSessions(sessionOf(request)),
  }));

  api.delete('/auth/sessions/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const s = sessionOf(request);
    if (!service.revokeById(s, id, ipOf(request))) {
      throw new ApiError('not_found', '세션을 찾을 수 없습니다.');
    }
    if (id === s.id) void reply.header('Set-Cookie', clearCookie(SESSION_COOKIE));
    return noContent(reply);
  });

  api.delete('/auth/sessions', async (request, reply) => {
    const { scope } = parseWith(scopeQuery, request.query);
    service.revokeScope(sessionOf(request), scope, ipOf(request));
    if (scope === 'all') void reply.header('Set-Cookie', clearCookie(SESSION_COOKIE));
    return noContent(reply);
  });

  const guarded = { preHandler: [api.authz.requireReauth] };

  api.put('/auth/password', guarded, async (request, reply) => {
    const body = parseWith(passwordBody, request.body);
    await service.changePassword(sessionOf(request), body.newPassword, ipOf(request));
    return noContent(reply);
  });

  api.post('/auth/totp/reset', guarded, async (request) =>
    service.startTotpReset(sessionOf(request)),
  );

  api.post('/auth/totp/confirm', guarded, async (request) => {
    const body = parseWith(confirmBody, request.body);
    return service.confirmTotp(sessionOf(request), body.code, ipOf(request));
  });

  api.post('/auth/recovery-codes', guarded, async (request) =>
    service.regenerateRecoveryCodes(sessionOf(request), ipOf(request)),
  );
}
