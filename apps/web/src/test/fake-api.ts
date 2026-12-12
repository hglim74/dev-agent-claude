import { vi } from 'vitest';

// 가짜 `fetch`: 경로별 응답 함수를 등록하고 호출 기록을 남긴다. 실제 네트워크는 쓰지 않는다.

export interface Call {
  method: string;
  path: string;
  /** `?a=1&b=2` 형태(없으면 빈 문자열) */
  search: string;
  headers: Record<string, string>;
  body: unknown;
}

export type Handler = (
  call: Call,
) => { status?: number; body?: unknown; headers?: Record<string, string> } | undefined;

export function errorBody(
  code: string,
  message: string,
  extra: Record<string, unknown> = {},
): unknown {
  return { error: { code, message, details: [], current: null, requestId: 'req-1', ...extra } };
}

export function makeFakeFetch(handlers: Record<string, Handler>): {
  fetch: typeof fetch;
  calls: Call[];
} {
  const calls: Call[] = [];
  const fn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input), 'http://localhost');
    const method = init?.method ?? 'GET';
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries((init?.headers ?? {}) as Record<string, string>))
      headers[k] = v;
    const call: Call = {
      method,
      path: url.pathname.replace(/^\/api\/v1/, ''),
      search: url.search,
      headers,
      body: typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined,
    };
    calls.push(call);
    const h = handlers[`${method} ${call.path}`];
    const r = h?.(call) ?? { status: 404, body: errorBody('not_found', '없음') };
    const status = r.status ?? 200;
    const text = status === 204 || r.body === undefined ? '' : JSON.stringify(r.body);
    return new Response(text || null, {
      status,
      headers: { 'Content-Type': 'application/json', ...r.headers },
    });
  });
  return { fetch: fn as unknown as typeof fetch, calls };
}
