import { describe, expect, it, vi } from 'vitest';
import { ApiClient } from './client';
import { ApiRequestError, parseErrorBody } from './errors';
import { errorBody, makeFakeFetch } from '../test/fake-api';

describe('ApiClient', () => {
  it('GET에는 CSRF·멱등성 헤더를 붙이지 않는다', async () => {
    const { fetch, calls } = makeFakeFetch({ 'GET /x': () => ({ body: { ok: 1 } }) });
    const c = new ApiClient({ fetchImpl: fetch });
    c.setCsrfToken('tok');
    await c.get('/x', { a: 1, b: undefined, c: '' });
    expect(calls[0]?.headers['X-CSRF-Token']).toBeUndefined();
    expect(calls[0]?.headers['Idempotency-Key']).toBeUndefined();
    expect(calls[0]?.path).toBe('/x');
  });

  it('쓰기 요청에는 X-CSRF-Token, If-Match, Idempotency-Key를 붙인다', async () => {
    const { fetch, calls } = makeFakeFetch({ 'PATCH /t': () => ({ body: {} }) });
    const c = new ApiClient({ fetchImpl: fetch, newKey: () => 'key-1' });
    c.setCsrfToken('tok');
    await c.patch('/t', { a: 1 }, { ifMatch: '"v1"', idempotency: true });
    const h = calls[0]!.headers;
    expect(h['X-CSRF-Token']).toBe('tok');
    expect(h['If-Match']).toBe('"v1"');
    expect(h['Idempotency-Key']).toBe('key-1');
    expect(h['Content-Type']).toBe('application/json');
    expect(calls[0]!.body).toEqual({ a: 1 });
  });

  it('다시 보내기는 주어진 키를 그대로 쓴다', async () => {
    const { fetch, calls } = makeFakeFetch({ 'POST /a': () => ({ status: 204 }) });
    const c = new ApiClient({ fetchImpl: fetch, newKey: () => 'new' });
    await c.post('/a', {}, { idempotency: 'same-key' });
    expect(calls[0]!.headers['Idempotency-Key']).toBe('same-key');
  });

  it('204는 undefined를 돌려주고 X-Last-Event-ID를 기억한다', async () => {
    const { fetch } = makeFakeFetch({
      'POST /auth/logout': () => ({ status: 204, headers: { 'X-Last-Event-ID': '77' } }),
    });
    const c = new ApiClient({ fetchImpl: fetch });
    await expect(c.post('/auth/logout')).resolves.toBeUndefined();
    expect(c.latestEventId).toBe('77');
  });

  it('오류 응답을 ApiRequestError로 바꾸고 401은 콜백을 부른다', async () => {
    const onUnauthenticated = vi.fn();
    const { fetch } = makeFakeFetch({
      'GET /session': () => ({
        status: 401,
        body: errorBody('unauthenticated', '로그인이 필요합니다.'),
      }),
    });
    const c = new ApiClient({ fetchImpl: fetch, onUnauthenticated });
    const err = await c.get('/session').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiRequestError);
    expect((err as ApiRequestError).code).toBe('unauthenticated');
    expect((err as ApiRequestError).requestId).toBe('req-1');
    expect(onUnauthenticated).toHaveBeenCalledOnce();
  });

  it('403 csrf_failed는 콜백만 부르고 자동으로 다시 보내지 않는다', async () => {
    const onCsrfFailed = vi.fn();
    const { fetch, calls } = makeFakeFetch({
      'POST /x': () => ({ status: 403, body: errorBody('csrf_failed', '거부') }),
    });
    const c = new ApiClient({ fetchImpl: fetch, onCsrfFailed });
    await expect(c.post('/x', {})).rejects.toMatchObject({ code: 'csrf_failed' });
    expect(onCsrfFailed).toHaveBeenCalledOnce();
    expect(calls).toHaveLength(1);
  });

  it('네트워크 오류는 network_error 코드의 예외다', async () => {
    const fetchImpl = vi.fn().mockRejectedValue(new TypeError('failed')) as unknown as typeof fetch;
    const c = new ApiClient({ fetchImpl });
    const err = (await c.get('/x').catch((e: unknown) => e)) as ApiRequestError;
    expect(err.isNetwork).toBe(true);
    expect(err.status).toBe(0);
  });

  it('412·409 충돌은 isConflict이고 current를 담는다', async () => {
    const { fetch } = makeFakeFetch({
      'PATCH /t': () => ({
        status: 412,
        body: errorBody('version_conflict', '변경됨', { current: { title: '새 제목' } }),
      }),
    });
    const c = new ApiClient({ fetchImpl: fetch });
    const err = (await c
      .patch('/t', {}, { ifMatch: '"a"' })
      .catch((e: unknown) => e)) as ApiRequestError;
    expect(err.isConflict).toBe(true);
    expect(err.current).toEqual({ title: '새 제목' });
  });
});

describe('parseErrorBody', () => {
  const headers = (m: Record<string, string>) => ({ get: (k: string) => m[k] ?? null });

  it('형식이 달라도 코드와 메시지를 채운다', () => {
    const e = parseErrorBody(502, '<html>', headers({ 'X-Request-ID': 'r9' }), '대체 문구');
    expect(e.code).toBe('http_502');
    expect(e.message).toBe('대체 문구');
    expect(e.requestId).toBe('r9');
  });

  it('Retry-After와 details를 읽는다', () => {
    const e = parseErrorBody(
      429,
      { error: { code: 'rate_limited', message: 'm', details: [{ path: 'a', message: 'b' }, 1] } },
      headers({ 'Retry-After': '12' }),
      'x',
    );
    expect(e.retryAfter).toBe(12);
    expect(e.details).toEqual([{ path: 'a', message: 'b' }]);
  });
});
