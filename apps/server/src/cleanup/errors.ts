// cleanup은 workflows·http를 import할 수 없다(02 6.2절). 도메인 오류는 이 클래스로 던지고 http 계층이 12 1.3절 코드로 바꾼다.

export class CleanupError extends Error {
  constructor(
    /** `http/errors.ts`의 `API_ERROR_STATUS` 키 */
    readonly code: string,
    message: string,
    readonly details: { path: string; message: string }[] = [],
  ) {
    super(message);
    this.name = 'CleanupError';
  }
}
