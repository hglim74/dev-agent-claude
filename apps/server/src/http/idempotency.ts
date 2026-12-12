import { createHash } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  claimIdempotencyKey,
  completeIdempotencyKey,
  releaseIdempotencyKey,
} from '../db/repos/idempotency.js';
import type { RepoDeps } from '../db/repos/deps.js';
import { ApiError, validationFailed } from './errors.js';

// 12 1.6절: 라우트에 `config: { idempotent: true }`를 주면 `Idempotency-Key`(UUID)가 필수다.
// 같은 키의 재요청은 저장한 응답을 `Idempotent-Replayed: true`와 함께 돌려주고 다시 실행하지 않는다.
// 같은 키·다른 본문은 `422 idempotency_mismatch`, 처리 중이면 `409 idempotency_in_progress`.
// 4xx·5xx는 저장하지 않는다(키를 풀어 재전송을 허용). 비밀값을 응답하는 요청에는 쓰지 않는다.

declare module 'fastify' {
  interface FastifyContextConfig {
    idempotent?: boolean;
  }
  interface FastifyRequest {
    /** 인증 단계(Step 11)가 채우는 관리자 ID. 로그인 전에는 null */
    userId: string | null;
    idempotency: { userId: string; key: string } | null;
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** 키 순서와 무관하게 같은 본문이면 같은 해시가 되도록 정렬해 직렬화한다. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const o = value as Record<string, unknown>;
  return `{${Object.keys(o)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`)
    .join(',')}}`;
}

export function bodyHash(body: unknown): string {
  return createHash('sha256')
    .update(body === undefined ? '' : canonicalJson(body))
    .digest('hex');
}

export function registerIdempotency(app: FastifyInstance, deps: RepoDeps): void {
  app.decorateRequest('userId', null);
  app.decorateRequest('idempotency', null);

  app.addHook('preHandler', async (request: FastifyRequest, reply: FastifyReply) => {
    if (request.routeOptions.config.idempotent !== true) return;
    const raw = request.headers['idempotency-key'];
    const key = Array.isArray(raw) ? undefined : raw;
    if (key === undefined || !UUID.test(key)) {
      throw validationFailed(
        [{ path: 'Idempotency-Key', message: 'UUID 형식의 Idempotency-Key 헤더가 필요합니다.' }],
        'Idempotency-Key 헤더가 필요합니다.',
      );
    }
    if (request.userId === null) {
      // 인증이 먼저 userId를 채워야 한다. 비인증 라우트에 idempotent를 건 설정 오류.
      throw new Error('idempotent 라우트는 인증된 사용자가 필요합니다.');
    }
    const claim = claimIdempotencyKey(deps, {
      userId: request.userId,
      key,
      method: request.method,
      path: request.url,
      bodyHash: bodyHash(request.body),
    });
    if (claim.kind === 'mismatch') {
      throw new ApiError('idempotency_mismatch', '같은 Idempotency-Key로 다른 요청을 보냈습니다.');
    }
    if (claim.kind === 'in_progress') {
      throw new ApiError('idempotency_in_progress', '같은 키의 요청이 아직 처리 중입니다.');
    }
    if (claim.kind === 'replay') {
      void reply.header('Idempotent-Replayed', 'true');
      void reply.code(claim.statusCode).type('application/json; charset=utf-8');
      return reply.send(claim.body === '' ? undefined : claim.body);
    }
    request.idempotency = { userId: request.userId, key };
  });

  app.addHook('onSend', async (request, reply, payload) => {
    const held = request.idempotency;
    if (held === null) return payload;
    request.idempotency = null;
    if (reply.statusCode >= 400) {
      releaseIdempotencyKey(deps, held.userId, held.key);
    } else {
      const text =
        typeof payload === 'string'
          ? payload
          : Buffer.isBuffer(payload)
            ? payload.toString('utf8')
            : '';
      completeIdempotencyKey(deps, held.userId, held.key, reply.statusCode, text);
    }
    return payload;
  });

  // 응답을 만들기 전에 연결이 끊긴 요청의 키는 풀어 준다.
  app.addHook('onRequestAbort', async (request) => {
    const held = request.idempotency;
    if (held === null) return;
    request.idempotency = null;
    releaseIdempotencyKey(deps, held.userId, held.key);
  });
}
