// workflows는 http를 import할 수 없다(02 6.2절). 도메인 오류는 이 클래스로 던지고 http 계층이 12 1.3절 코드로 바꾼다.

export interface ServiceErrorDetail {
  path: string;
  message: string;
}

export class ServiceError extends Error {
  readonly details: ServiceErrorDetail[];
  readonly current: unknown;

  constructor(
    /** `http/errors.ts`의 `API_ERROR_STATUS` 키 */
    readonly code: string,
    message: string,
    init: { details?: ServiceErrorDetail[]; current?: unknown } = {},
  ) {
    super(message);
    this.name = 'ServiceError';
    this.details = init.details ?? [];
    this.current = init.current ?? null;
  }
}

export const svcError = (
  code: string,
  message: string,
  init?: { details?: ServiceErrorDetail[]; current?: unknown },
): ServiceError => new ServiceError(code, message, init);
