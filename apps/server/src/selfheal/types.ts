import type { Importance, Severity } from '@devserver/shared';

// 21 3절: 감지 입력과 처리 결과의 공통 모양.

export type IncidentDetector = 'DET-1' | 'DET-2' | 'DET-3' | 'DET-4' | 'DET-5' | 'DET-6';

/** 서버 코드가 던지는 오류의 분류(21 3.2절). 분류하지 않은 예외는 `internal`이다. */
export type ErrorCategory = 'internal' | 'external' | 'config' | 'capacity' | 'rejection';

/** 감지 입력이 어디서 왔는가(제외 대상 판정용, 21 3.2절) */
export type DetectionOrigin =
  | 'server'
  | 'target_project'
  | 'external_service'
  | 'usage_limit'
  | 'resource_limit'
  | 'config_env'
  | 'normal_reject';

export interface Detection {
  detector: IncidentDetector;
  errorClass: string;
  message: string;
  stack?: string | undefined;
  /** DET-5·API 예외의 경로 템플릿과 메서드 */
  route?: string | undefined;
  method?: string | undefined;
  requestId?: string | undefined;
  jobId?: string | undefined;
  source?: 'api' | 'job' | 'periodic' | 'boot' | undefined;
  jobFailed?: boolean | undefined;
  periodicRecovered?: boolean | undefined;
  dbFailure?: boolean | undefined;
  /** 스택·경로로 알 수 없을 때 호출자가 지정하는 모듈 */
  module?: string | undefined;
  origin?: DetectionOrigin | undefined;
  /** 외부 서비스 응답 상태(5xx 등) */
  externalStatus?: number | undefined;
  /** 미리 계산한 지문(DET-5) */
  fingerprint?: string | undefined;
  /** 같은 `requestId`·`jobId`의 서버 로그(최대 50줄만 쓴다) */
  logLines?: string[] | undefined;
  /** 발생 횟수 등 부가 정보(설명 본문에 들어간다) */
  detail?: Record<string, unknown> | undefined;
  /** 호출자가 이미 안 DET-3 재기동 시각 등 */
  occurredAt?: number | undefined;
}

export type Disposition = 'created' | 'merged' | 'suppressed' | 'recorded';

export type HandleResult =
  | { outcome: 'excluded'; reason: string }
  | {
      outcome: Disposition;
      incidentId: string;
      fingerprint: string;
      ticketId: string | null;
      ticketKey: string | null;
      severity: Severity;
      importance: Importance;
    };
