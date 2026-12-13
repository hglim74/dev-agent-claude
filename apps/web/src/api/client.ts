import { ko } from '../messages/ko';
import { ApiRequestError, NETWORK_ERROR_CODE, parseErrorBody } from './errors';

// 12 1절·13 4절: 모든 요청이 지나는 얇은 클라이언트.
// - `GET`·`HEAD` 외에는 `X-CSRF-Token`(4절 4항), 수정 요청은 `If-Match`(3항),
//   `ⓘ` 요청은 `Idempotency-Key`(4항)를 붙인다.
// - 응답의 `X-Last-Event-ID`를 보관해 SSE 구독 시작점으로 쓴다(9절).

export const API_PREFIX = '/api/v1';

export type QueryValue = string | number | boolean | null | undefined | readonly string[];

export interface RequestOptions {
  query?: Record<string, QueryValue>;
  body?: unknown;
  /** multipart 본문(파일 첨부). `Content-Type`은 브라우저가 경계와 함께 정한다. */
  form?: FormData;
  /** 수정 요청의 `If-Match`(현재 etag 그대로, 따옴표 포함) */
  ifMatch?: string;
  /** true면 새 키를 만들고, 문자열이면 그 키를 쓴다(네트워크 오류 뒤 "다시 보내기"만 같은 키). */
  idempotency?: boolean | string;
  signal?: AbortSignal;
  /** 응답 헤더가 필요할 때(예: 설정 조회의 `ETag`). 본문을 읽기 전에 불린다. */
  onHeaders?: (headers: Headers) => void;
}

export interface ApiClientOptions {
  fetchImpl?: typeof fetch;
  baseUrl?: string;
  /** `401`을 받으면 부른다(세션 만료). */
  onUnauthenticated?: () => void;
  /** `403 csrf_failed`를 받으면 부른다(세션을 다시 읽는다). 요청은 자동으로 다시 보내지 않는다. */
  onCsrfFailed?: () => void;
  newKey?: () => string;
}

export function newIdempotencyKey(): string {
  return globalThis.crypto.randomUUID();
}

function buildQuery(query: Record<string, QueryValue> | undefined): string {
  if (!query) return '';
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(query)) {
    if (v === undefined || v === null || v === '') continue;
    if (Array.isArray(v)) {
      for (const x of v as readonly string[]) p.append(k, x);
      continue;
    }
    p.set(k, String(v));
  }
  const s = p.toString();
  return s ? `?${s}` : '';
}

export class ApiClient {
  private readonly fetchImpl: typeof fetch;
  private readonly baseUrl: string;
  private csrf: string | null = null;
  private lastEventId: string | null = null;

  private handlers: Pick<ApiClientOptions, 'onUnauthenticated' | 'onCsrfFailed'>;

  constructor(private readonly opts: ApiClientOptions = {}) {
    this.handlers = { onUnauthenticated: opts.onUnauthenticated, onCsrfFailed: opts.onCsrfFailed };
    // `fetch`는 호출 시점의 전역을 쓴다(시험에서 교체 가능).
    this.fetchImpl = opts.fetchImpl ?? ((...a) => globalThis.fetch(...a));
    this.baseUrl = opts.baseUrl ?? '';
  }

  /** 세션 계층이 401·csrf_failed 처리 콜백을 연결한다(생성 시 옵션을 덮어쓴다). */
  setHandlers(h: Pick<ApiClientOptions, 'onUnauthenticated' | 'onCsrfFailed'>): void {
    this.handlers = { ...this.handlers, ...h };
  }

  setCsrfToken(token: string | null): void {
    this.csrf = token;
  }

  get csrfToken(): string | null {
    return this.csrf;
  }

  /** 마지막으로 받은 `X-Last-Event-ID`(숫자 문자열) */
  get latestEventId(): string | null {
    return this.lastEventId;
  }

  url(path: string, query?: Record<string, QueryValue>): string {
    return `${this.baseUrl}${API_PREFIX}${path}${buildQuery(query)}`;
  }

  async request<T>(method: string, path: string, o: RequestOptions = {}): Promise<T> {
    const headers: Record<string, string> = { Accept: 'application/json' };
    const isRead = method === 'GET' || method === 'HEAD';
    if (!isRead && this.csrf) headers['X-CSRF-Token'] = this.csrf;
    if (o.ifMatch !== undefined) headers['If-Match'] = o.ifMatch;
    if (o.idempotency) {
      headers['Idempotency-Key'] =
        typeof o.idempotency === 'string'
          ? o.idempotency
          : (this.opts.newKey ?? newIdempotencyKey)();
    }
    let body: string | FormData | undefined;
    if (o.form !== undefined) {
      body = o.form;
    } else if (o.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(o.body);
    }

    let res: Response;
    try {
      res = await this.fetchImpl(this.url(path, o.query), {
        method,
        headers,
        body,
        credentials: 'same-origin',
        cache: 'no-store',
        signal: o.signal,
      });
    } catch (e) {
      if (o.signal?.aborted) throw e;
      throw new ApiRequestError({
        status: 0,
        code: NETWORK_ERROR_CODE,
        message: ko.states.networkError,
      });
    }

    o.onHeaders?.(res.headers);
    const eventId = res.headers.get('X-Last-Event-ID');
    if (eventId !== null && /^\d+$/.test(eventId)) this.lastEventId = eventId;

    if (res.status === 204) return undefined as T;

    const text = await res.text();
    let json: unknown = undefined;
    if (text) {
      try {
        json = JSON.parse(text);
      } catch {
        json = undefined;
      }
    }

    if (!res.ok) {
      const err = parseErrorBody(
        res.status,
        json,
        res.headers,
        res.statusText || ko.states.networkError,
      );
      if (err.status === 401 && err.code === 'unauthenticated') this.handlers.onUnauthenticated?.();
      if (err.status === 403 && err.code === 'csrf_failed') this.handlers.onCsrfFailed?.();
      throw err;
    }
    return json as T;
  }

  /**
   * 응답 상태 코드만 확인한다(헤더를 받으면 본문을 읽지 않고 닫는다). 닫힌 SSE 연결이
   * `410`(보존 기간 지남)인지 `429`(스트림 초과)인지 가릴 때 쓴다. 네트워크 오류는 0.
   */
  async probeStatus(path: string, query?: Record<string, QueryValue>): Promise<number> {
    const ctl = new AbortController();
    try {
      const res = await this.fetchImpl(this.url(path, query), {
        method: 'GET',
        headers: { Accept: 'text/event-stream' },
        credentials: 'same-origin',
        cache: 'no-store',
        signal: ctl.signal,
      });
      void res.body?.cancel().catch(() => undefined);
      return res.status;
    } catch {
      return 0;
    } finally {
      ctl.abort();
    }
  }

  get<T>(path: string, query?: Record<string, QueryValue>, signal?: AbortSignal): Promise<T> {
    return this.request<T>('GET', path, { query, signal });
  }

  /** 본문과 함께 `ETag` 헤더를 돌려 준다(없으면 null). */
  async getWithEtag<T>(
    path: string,
    query?: Record<string, QueryValue>,
  ): Promise<{ data: T; etag: string | null }> {
    let etag: string | null = null;
    const data = await this.request<T>('GET', path, {
      query,
      onHeaders: (h) => {
        etag = h.get('ETag');
      },
    });
    return { data, etag };
  }

  post<T>(path: string, body?: unknown, o: Omit<RequestOptions, 'body'> = {}): Promise<T> {
    return this.request<T>('POST', path, { ...o, body });
  }

  postForm<T>(
    path: string,
    form: FormData,
    o: Omit<RequestOptions, 'form' | 'body'> = {},
  ): Promise<T> {
    return this.request<T>('POST', path, { ...o, form });
  }

  putForm<T>(
    path: string,
    form: FormData,
    o: Omit<RequestOptions, 'form' | 'body'> = {},
  ): Promise<T> {
    return this.request<T>('PUT', path, { ...o, form });
  }

  put<T>(path: string, body?: unknown, o: Omit<RequestOptions, 'body'> = {}): Promise<T> {
    return this.request<T>('PUT', path, { ...o, body });
  }

  patch<T>(path: string, body: unknown, o: Omit<RequestOptions, 'body'> = {}): Promise<T> {
    return this.request<T>('PATCH', path, { ...o, body });
  }

  delete<T>(path: string, o: RequestOptions = {}): Promise<T> {
    return this.request<T>('DELETE', path, o);
  }
}
