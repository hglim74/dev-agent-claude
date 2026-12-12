import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { ApiError } from './errors.js';
import { parseWith, toApiError } from './errors.js';
import {
  assertIfMatch,
  makeEtag,
  nextUpdatedAt,
  normalizeEtag,
  requireIfMatch,
} from './if-match.js';
import {
  buildPage,
  cursorFingerprint,
  decodeCursor,
  encodeCursor,
  parsePageQuery,
} from './pagination.js';
import { bodyHash, canonicalJson } from './idempotency.js';
import { hostnameOf, policyFromPublicOrigin } from './security/origin.js';
import type { FastifyRequest } from 'fastify';

const req = (h: Record<string, string>): FastifyRequest =>
  ({ headers: h }) as unknown as FastifyRequest;
const code = (fn: () => unknown): string | undefined => {
  try {
    fn();
  } catch (e) {
    return (e as ApiError).code;
  }
  return undefined;
};

describe('오류 변환', () => {
  it('Zod 위반은 모든 항목을 details에 담는다', () => {
    try {
      parseWith(z.object({ a: z.string(), b: z.number() }), {});
      expect.unreachable();
    } catch (e) {
      const api = e as ApiError;
      expect(api.code).toBe('validation_failed');
      expect(api.status).toBe(400);
      expect(api.details.map((d) => d.path).sort()).toEqual(['a', 'b']);
    }
  });

  it('Fastify 오류는 12 1.3절 코드로, 내부 예외 문구는 숨긴다', () => {
    expect(toApiError(Object.assign(new Error('x'), { statusCode: 413 })).api.code).toBe(
      'payload_too_large',
    );
    const json = toApiError(
      Object.assign(new Error('x'), { statusCode: 400, code: 'FST_ERR_CTP_INVALID_JSON_BODY' }),
    );
    expect(json.api.code).toBe('validation_failed');
    const boom = toApiError(new Error('SECRET /home/x/path'));
    expect(boom.internal).toBe(true);
    expect(boom.api.code).toBe('internal_error');
    expect(boom.api.message).not.toContain('SECRET');
  });
});

describe('페이지네이션', () => {
  it('limit 기본 50·최대 200, 범위 밖은 400', () => {
    expect(parsePageQuery({}).limit).toBe(50);
    expect(parsePageQuery({ limit: '200' }).limit).toBe(200);
    expect(code(() => parsePageQuery({ limit: '201' }))).toBe('validation_failed');
    expect(code(() => parsePageQuery({ limit: '0' }))).toBe('validation_failed');
    expect(code(() => parsePageQuery({ limit: 'abc' }))).toBe('validation_failed');
  });

  it('커서는 같은 필터에서만 유효하다', () => {
    const fp = cursorFingerprint({ status: 'open', sort: 'created' });
    const c = encodeCursor({ sort: 123, id: 'T1' }, fp);
    expect(decodeCursor(c, fp)).toEqual({ sort: 123, id: 'T1' });
    expect(
      code(() => decodeCursor(c, cursorFingerprint({ status: 'done', sort: 'created' }))),
    ).toBe('invalid_cursor');
    expect(code(() => decodeCursor('###', fp))).toBe('invalid_cursor');
    expect(code(() => decodeCursor(Buffer.from('{"s":{},"i":1}').toString('base64url'), fp))).toBe(
      'invalid_cursor',
    );
  });

  it('buildPage는 limit+1건에서 nextCursor를 만든다', () => {
    const fp = 'f';
    const rows = [1, 2, 3].map((n) => ({ id: `I${n}`, at: n }));
    const p = buildPage(rows, 2, fp, (r) => ({ sort: r.at, id: r.id }));
    expect(p.items).toHaveLength(2);
    expect(decodeCursor(p.nextCursor!, fp)).toEqual({ sort: 2, id: 'I2' });
    expect(buildPage(rows, 3, fp, (r) => ({ sort: r.at, id: r.id })).nextCursor).toBeNull();
  });
});

describe('If-Match', () => {
  it('없으면 428, 다르면 412 + current, 같으면 통과', () => {
    expect(code(() => requireIfMatch(req({})))).toBe('precondition_required');
    expect(code(() => requireIfMatch(req({ 'if-match': '*' })))).toBe('precondition_required');
    expect(code(() => assertIfMatch(req({ 'if-match': '"5"' }), 6, { updatedAt: 6 }))).toBe(
      'version_conflict',
    );
    expect(() => assertIfMatch(req({ 'if-match': 'W/"6", "9"' }), 6, null)).not.toThrow();
    expect(normalizeEtag(makeEtag(42))).toBe('42');
  });

  it('updatedAt은 항상 직전 값보다 크다', () => {
    expect(nextUpdatedAt(100, 100)).toBe(101);
    expect(nextUpdatedAt(100, 50)).toBe(100);
    expect(nextUpdatedAt(100, null)).toBe(100);
  });
});

describe('멱등성·Host 보조', () => {
  it('본문 해시는 키 순서와 무관하다', () => {
    expect(canonicalJson({ b: 1, a: [2, { d: 1, c: 2 }] })).toBe('{"a":[2,{"c":2,"d":1}],"b":1}');
    expect(bodyHash({ a: 1, b: 2 })).toBe(bodyHash({ b: 2, a: 1 }));
    expect(bodyHash({ a: 1 })).not.toBe(bodyHash({ a: 2 }));
    expect(bodyHash(undefined)).toBe(bodyHash(undefined));
  });

  it('hostnameOf는 포트를 떼고 이상한 값은 거부한다', () => {
    expect(hostnameOf('Dev.Example.com:8720')).toBe('dev.example.com');
    expect(hostnameOf('[::1]:80')).toBe('[::1]');
    expect(hostnameOf('a.com/@evil')).toBeNull();
    expect(hostnameOf(undefined)).toBeNull();
    expect(
      policyFromPublicOrigin('https://dev.example.com/').allowedOrigins.has(
        'https://dev.example.com',
      ),
    ).toBe(true);
  });
});
