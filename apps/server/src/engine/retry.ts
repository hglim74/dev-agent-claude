import type { StreamSummary } from '../adapters/ai/stream-parser.js';
import type { ResumeSituation } from '../prompts/assemble.js';
import type { JudgeResult } from './judge.js';

// 08 7.3절: 재시도·에스컬레이션. 재시도 횟수를 쓰는 것은 `failed`뿐이다.

export const MAX_TURNS_CAP = 500;
export const MAX_TURNS_FACTOR = 1.5;
export const INCIDENT_AI_RUN_LIMIT = 15;
export const LOCK_WAIT_RETRY_DELAY_MS = 30_000;

/** 최대 턴 도달이면 다음 시도의 턴(1.5배, 소수 버림, 상한 500). 25 → 37 → 55. */
export function nextMaxTurns(prev: number): number {
  return Math.min(MAX_TURNS_CAP, Math.floor(prev * MAX_TURNS_FACTOR));
}

export function isMaxTurnsReached(summary: StreamSummary, stderrTail = ''): boolean {
  return (
    summary.resultSubtype === 'error_max_turns' ||
    /Reached max turns/i.test(`${summary.resultText ?? ''}\n${stderrTail}`)
  );
}

/** 명령 출력에 의존성 캐시 락 오류가 있으면 30초 뒤 명령만 1회 다시 실행한다(재시도 횟수 불변). */
export function isLockWaitTimeout(output: string): boolean {
  return /Timeout waiting to lock/.test(output);
}

export type RetryDecision =
  | { action: 'retry'; nextRetryCount: number; attempt: number; total: number }
  | { action: 'exhausted'; reason: 'retries' | 'incident_cap' | 'env_errors' }
  | { action: 'requeue' }; // 재시도 횟수를 쓰지 않는 종료(한도·중단·질문 등)

export interface RetryState {
  retryCount: number;
  maxRetries: number;
  /** 자가 장애 티켓이면 하위 티켓을 합친 AI run 수(이번 run 포함) */
  incidentAiRuns?: number | null;
  /** 같은 작업의 환경 오류 연속 횟수(이번 run 반영 후) */
  envErrorStreak?: number;
}

/** run 판정 뒤 다음 동작. 소진이면 `jobs.state='failed'`, `action`/`failed`로 둔다. */
export function decideNext(judged: JudgeResult, s: RetryState): RetryDecision {
  if (judged.verdict === 'interrupted' && judged.interruptReason === 'environment') {
    return (s.envErrorStreak ?? 0) >= 3
      ? { action: 'exhausted', reason: 'env_errors' }
      : { action: 'requeue' };
  }
  if (!judged.consumesRetry) return { action: 'requeue' };
  if (s.incidentAiRuns != null && s.incidentAiRuns >= INCIDENT_AI_RUN_LIMIT) {
    return { action: 'exhausted', reason: 'incident_cap' };
  }
  if (s.retryCount >= s.maxRetries) return { action: 'exhausted', reason: 'retries' };
  return {
    action: 'retry',
    nextRetryCount: s.retryCount + 1,
    attempt: s.retryCount + 2,
    total: s.maxRetries + 1,
  };
}

/** 재시도 때 같은 세션에 보낼 이어하기 프롬프트 종류: 형식 오류면 형식 재요청, 그 밖은 일반 재시도. */
export function followUpFor(judged: JudgeResult): ResumeSituation {
  return judged.code === 'contract' ? 'format_retry' : 'retry';
}
