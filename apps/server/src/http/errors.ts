import type { FastifyError, FastifyReply, FastifyRequest } from 'fastify';
import type { ZodError } from 'zod';
import { ServiceError } from '../workflows/errors.js';

// 12 1.3절: 모든 오류는 `{ error: { code, message, details, current, requestId } }`.
// 내부 예외 문구·스택은 담지 않는다.

export const API_ERROR_STATUS = {
  validation_failed: 400,
  invalid_cursor: 400,
  immutable_field: 400,
  key_not_allowed: 400,
  push_endpoint_denied: 400,
  branch_not_found: 400,
  github_required: 400,
  command_denied: 400,
  invalid_secret_file: 400,
  path_denied: 400,
  weak_password: 400,
  invalid_code: 400,
  login_failed: 401,
  challenge_expired: 401,
  unauthenticated: 401,
  csrf_failed: 403,
  reauth_required: 403,
  reauth_failed: 403,
  not_editable: 403,
  forbidden: 403,
  not_found: 404,
  file_missing: 404,
  commit_not_found: 404,
  project_not_active: 409,
  ticket_closed: 409,
  locked_after_merge: 409,
  invalid_ticket_type: 409,
  subtask_started: 409,
  action_not_allowed: 409,
  deploy_uploading: 409,
  answer_required: 409,
  job_running: 409,
  system_project: 409,
  invalid_project_status: 409,
  script_locked: 409,
  secret_managed_by_env: 409,
  merge_applied: 409,
  remote_state_unknown: 409,
  use_wizard_cancel: 409,
  slug_taken: 409,
  prefix_taken: 409,
  folder_not_empty: 409,
  step_order: 409,
  step_running: 409,
  repo_exists: 409,
  step_not_skippable: 409,
  step_failed: 422,
  sync_failed: 422,
  parent_is_repo: 422,
  folder_registered: 409,
  claude_md_exists: 409,
  folder_check_failed: 422,
  ticket_paused: 409,
  decision_expired: 409,
  already_answered: 409,
  approval_expired: 409,
  unresolved_comments: 409,
  updater_not_installed: 409,
  protected_files_unconfirmed: 409,
  not_anchor_comment: 409,
  totp_already_enrolled: 409,
  project_read_only: 409,
  state_conflict: 409,
  stale_target: 409,
  not_incident_ticket: 409,
  ticket_not_done: 409,
  not_merged: 409,
  edit_conflict: 409,
  dirty_worktree: 409,
  path_exists: 409,
  nothing_to_commit: 409,
  not_default_branch: 409,
  already_approved: 409,
  in_ticket_review: 409,
  ambiguous_sha: 409,
  already_linked: 409,
  meeting_closed: 409,
  meeting_item_linked: 409,
  summary_in_progress: 409,
  meeting_limit: 422,
  nothing_to_summarize: 422,
  cleanup_running: 409,
  update_in_progress: 409,
  candidate_expired: 409,
  protected_target: 409,
  not_removable: 409,
  already_decided: 409,
  idempotency_in_progress: 409,
  version_conflict: 412,
  payload_too_large: 413,
  file_too_large: 413,
  attachment_type: 415,
  log_expired: 410,
  unsupported_ticket_type: 422,
  folder_delete_denied: 422,
  dependency_invalid: 422,
  dependency_cycle: 422,
  dependency_limit: 422,
  subtask_limit: 422,
  attachment_limit: 422,
  invalid_option: 422,
  host_not_allowed: 421,
  idempotency_mismatch: 422,
  precondition_required: 428,
  rate_limited: 429,
  too_many_streams: 429,
  login_blocked: 429,
  release_in_progress: 409,
  tag_exists: 409,
  release_input_locked: 409,
  not_deployed: 409,
  bundle_not_found: 409,
  approval_pending: 409,
  version_code_too_low: 422,
  fraction_not_increased: 422,
  track_not_higher: 422,
  artifact_expired: 410,
  remote_unavailable: 502,
  folder_move_failed: 500,
  internal_error: 500,
  setup_required: 503,
  unavailable: 503,
} as const;

export type ApiErrorCode = keyof typeof API_ERROR_STATUS;

export interface ErrorDetail {
  path: string;
  message: string;
}

export interface ApiErrorInit {
  details?: ErrorDetail[];
  /** `409`·`412`에서 최신 값 */
  current?: unknown;
  headers?: Record<string, string>;
}

export class ApiError extends Error {
  readonly status: number;
  readonly details: ErrorDetail[];
  readonly current: unknown;
  readonly headers: Record<string, string>;

  constructor(
    readonly code: ApiErrorCode,
    message: string,
    init: ApiErrorInit = {},
  ) {
    super(message);
    this.name = 'ApiError';
    this.status = API_ERROR_STATUS[code];
    this.details = init.details ?? [];
    this.current = init.current ?? null;
    this.headers = init.headers ?? {};
  }
}

export interface ErrorBody {
  error: {
    code: ApiErrorCode;
    message: string;
    details: ErrorDetail[];
    current: unknown;
    requestId: string;
  };
}

export function errorBody(e: ApiError, requestId: string): ErrorBody {
  return {
    error: {
      code: e.code,
      message: e.message,
      details: e.details,
      current: e.current,
      requestId,
    },
  };
}

export function zodDetails(error: ZodError): ErrorDetail[] {
  return error.issues.map((i) => ({ path: i.path.join('.'), message: i.message }));
}

export function validationFailed(details: ErrorDetail[], message?: string): ApiError {
  return new ApiError('validation_failed', message ?? '입력값이 올바르지 않습니다.', { details });
}

/** Zod 스키마로 입력을 검증한다. 모든 위반을 `details`에 담고 일부만 통과시키지 않는다. */
export function parseWith<T>(
  schema: {
    safeParse(input: unknown): { success: true; data: T } | { success: false; error: ZodError };
  },
  input: unknown,
): T {
  const r = schema.safeParse(input);
  if (!r.success) throw validationFailed(zodDetails(r.error));
  return r.data;
}

export function notFound(message = '대상을 찾을 수 없습니다.'): ApiError {
  return new ApiError('not_found', message);
}

/** Fastify가 던지는 오류(JSON 문법·본문 크기·미디어 형식 등)를 12 1.3절 코드로 바꾼다. */
export function toApiError(error: unknown): { api: ApiError; internal: boolean } {
  if (error instanceof ApiError) return { api: error, internal: false };
  if (error instanceof ServiceError) {
    if (error.code in API_ERROR_STATUS) {
      return {
        api: new ApiError(error.code as ApiErrorCode, error.message, {
          details: error.details,
          current: error.current,
        }),
        internal: false,
      };
    }
    return {
      api: new ApiError(
        'internal_error',
        '서버 내부 오류가 발생했습니다. 요청 ID로 로그를 확인하세요.',
      ),
      internal: true,
    };
  }
  // cleanup 계층의 도메인 오류(http를 import할 수 없어 이름으로 알아본다)
  if (error instanceof Error && error.name === 'CleanupError') {
    const ce = error as Error & { code: string; details?: ErrorDetail[] };
    if (ce.code in API_ERROR_STATUS) {
      return {
        api: new ApiError(ce.code as ApiErrorCode, ce.message, { details: ce.details ?? [] }),
        internal: false,
      };
    }
  }
  const fe = error as Partial<FastifyError> | null;
  const status = typeof fe?.statusCode === 'number' ? fe.statusCode : 500;
  const fcode = typeof fe?.code === 'string' ? fe.code : '';
  if (status === 413 || fcode === 'FST_ERR_CTP_BODY_TOO_LARGE') {
    return {
      api: new ApiError('payload_too_large', '요청 본문이 너무 큽니다(JSON은 1MB까지).'),
      internal: false,
    };
  }
  if (status >= 400 && status < 500) {
    const message =
      fcode === 'FST_ERR_CTP_INVALID_JSON_BODY' || fcode === 'FST_ERR_CTP_EMPTY_JSON_BODY'
        ? '요청 본문이 올바른 JSON이 아닙니다.'
        : fcode === 'FST_ERR_CTP_INVALID_MEDIA_TYPE'
          ? '지원하지 않는 Content-Type입니다(application/json).'
          : '요청이 올바르지 않습니다.';
    return { api: validationFailed([], message), internal: false };
  }
  return {
    api: new ApiError(
      'internal_error',
      '서버 내부 오류가 발생했습니다. 요청 ID로 로그를 확인하세요.',
    ),
    internal: true,
  };
}

export function sendApiError(reply: FastifyReply, e: ApiError, requestId: string): FastifyReply {
  for (const [k, v] of Object.entries(e.headers)) void reply.header(k, v);
  return reply.code(e.status).type('application/json; charset=utf-8').send(errorBody(e, requestId));
}

export type ErrorLogFn = (request: FastifyRequest, error: unknown) => void;
