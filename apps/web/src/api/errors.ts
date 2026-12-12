// 12 1.3절 오류 형식을 화면이 쓰기 쉬운 예외로 바꾼다.

export interface ApiErrorDetail {
  path: string;
  message: string;
}

export class ApiRequestError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details: ApiErrorDetail[];
  readonly current: Record<string, unknown> | null;
  readonly requestId: string | null;
  /** `Retry-After`(초). 없으면 null */
  readonly retryAfter: number | null;

  constructor(init: {
    status: number;
    code: string;
    message: string;
    details?: ApiErrorDetail[];
    current?: Record<string, unknown> | null;
    requestId?: string | null;
    retryAfter?: number | null;
  }) {
    super(init.message);
    this.name = 'ApiRequestError';
    this.status = init.status;
    this.code = init.code;
    this.details = init.details ?? [];
    this.current = init.current ?? null;
    this.requestId = init.requestId ?? null;
    this.retryAfter = init.retryAfter ?? null;
  }

  /** 네트워크 오류(서버에 닿지 못함). 같은 `Idempotency-Key`로 다시 보내도 된다. */
  get isNetwork(): boolean {
    return this.code === 'network_error';
  }

  /** 12 1.5·1.6절: 자동 재전송하지 않고 최신 값을 보여 줘야 하는 충돌 */
  get isConflict(): boolean {
    return (
      this.status === 412 ||
      (this.status === 409 &&
        ['version_conflict', 'state_conflict', 'stale_target'].includes(this.code))
    );
  }
}

export const NETWORK_ERROR_CODE = 'network_error';

export function isApiError(e: unknown): e is ApiRequestError {
  return e instanceof ApiRequestError;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** 응답 본문에서 오류를 읽는다. 형식이 달라도 코드·메시지는 항상 채운다. */
export function parseErrorBody(
  status: number,
  body: unknown,
  headers: { get(name: string): string | null },
  fallbackMessage: string,
): ApiRequestError {
  const retryRaw = headers.get('Retry-After');
  const retry = retryRaw !== null && /^\d+$/.test(retryRaw) ? Number(retryRaw) : null;
  const err = isRecord(body) && isRecord(body.error) ? body.error : null;
  const details: ApiErrorDetail[] = [];
  if (err && Array.isArray(err.details)) {
    for (const d of err.details) {
      if (isRecord(d) && typeof d.path === 'string' && typeof d.message === 'string') {
        details.push({ path: d.path, message: d.message });
      }
    }
  }
  return new ApiRequestError({
    status,
    code: err && typeof err.code === 'string' ? err.code : `http_${status}`,
    message: err && typeof err.message === 'string' && err.message ? err.message : fallbackMessage,
    details,
    current: err && isRecord(err.current) ? err.current : null,
    requestId:
      err && typeof err.requestId === 'string' ? err.requestId : headers.get('X-Request-ID'),
    retryAfter: retry,
  });
}
