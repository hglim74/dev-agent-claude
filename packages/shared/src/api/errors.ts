import { z } from 'zod';

// 12 1.3·1.4·1.5·1.6절: 공통 오류 코드와 오류 응답 형식.

export const COMMON_ERROR_STATUS = {
  validation_failed: 400,
  invalid_cursor: 400,
  unauthenticated: 401,
  csrf_failed: 403,
  reauth_required: 403,
  not_found: 404,
  project_read_only: 409,
  state_conflict: 409,
  stale_target: 409,
  idempotency_in_progress: 409,
  version_conflict: 412,
  payload_too_large: 413,
  host_not_allowed: 421,
  idempotency_mismatch: 422,
  precondition_required: 428,
  rate_limited: 429,
  internal_error: 500,
  setup_required: 503,
} as const;

export type CommonErrorCode = keyof typeof COMMON_ERROR_STATUS;
export const COMMON_ERROR_CODES = Object.keys(COMMON_ERROR_STATUS) as CommonErrorCode[];

export const ErrorDetailSchema = z.object({
  path: z.string(),
  message: z.string(),
});
export type ErrorDetail = z.infer<typeof ErrorDetailSchema>;

/** `current`는 409·412에서 최신 값, 그 밖에는 null. */
export const ErrorResponseSchema = z.object({
  error: z.object({
    code: z.string().min(1),
    message: z.string().min(1),
    details: z.array(ErrorDetailSchema),
    current: z.record(z.string(), z.unknown()).nullable(),
    requestId: z.string().min(1),
  }),
});
export type ErrorResponse = z.infer<typeof ErrorResponseSchema>;

export function isCommonErrorCode(code: string): code is CommonErrorCode {
  return Object.hasOwn(COMMON_ERROR_STATUS, code);
}

export function buildErrorResponse(input: {
  code: string;
  message: string;
  requestId: string;
  details?: ErrorDetail[];
  current?: Record<string, unknown> | null;
}): ErrorResponse {
  return {
    error: {
      code: input.code,
      message: input.message,
      details: input.details ?? [],
      current: input.current ?? null,
      requestId: input.requestId,
    },
  };
}

/** zod 오류를 `400 validation_failed`의 `details`로 바꾼다(모든 항목을 담는다). */
export function zodIssuesToDetails(error: z.ZodError): ErrorDetail[] {
  return error.issues.map((issue) => ({
    path: issue.path.map(String).join('.'),
    message: issue.message,
  }));
}
