import type { Grade } from '@devserver/shared';

// 21 4.3·6.2절, SEC-39: 티켓 폭주 상한. 서버 코드가 강제하는 순수 판정.

export const HOUR_MS = 3_600_000;
export const DAY_MS = 24 * HOUR_MS;

/** 미종료 자가 장애 티켓 상한 */
export const MAX_OPEN_INCIDENT_TICKETS = 10;
/** "긴급" 예외를 포함한 24시간 전체 합계 상한 */
export const MAX_TICKETS_PER_DAY_CRITICAL_TOTAL = 20;
/** 티켓 1건의 AI run 총수 상한(재시도·이어하기 포함) */
export const INCIDENT_RUN_LIMIT = 15;
/** 같은 지문의 수정 세대 상한. 이 값 이상이면 AI 작업을 배정하지 않는다. */
export const MAX_FIX_GENERATION = 2;
/** 같은 지문 코멘트 간격 */
export const MERGE_COMMENT_INTERVAL_MS = HOUR_MS;
/** 취소·"변경 없이 완료"한 지문의 횟수만 기록하는 기간 */
export const DISMISSED_QUIET_MS = 30 * DAY_MS;

export interface CreationLimits {
  maxPerHour: number;
  maxPerDay: number;
}

export interface CreationCounts {
  /** 최근 1시간에 만든 자가 장애 티켓 수(전체) */
  lastHour: number;
  /** 최근 24시간에 만든 자가 장애 티켓 수(전체, "긴급" 포함) */
  lastDay: number;
  /** 미종료 자가 장애 티켓 수 */
  open: number;
}

export type CreationDecision =
  { allow: true; viaCriticalException: boolean } | { allow: false; reason: string };

/**
 * 새 티켓을 만들어도 되는가.
 * 일반: 1시간·24시간·미종료 상한을 모두 지켜야 한다.
 * "긴급": 위 상한과 별개로 만들되 24시간 전체 합계 20건을 넘지 않는다.
 */
export function decideCreation(
  grade: Grade,
  counts: CreationCounts,
  limits: CreationLimits,
): CreationDecision {
  const normalOk =
    counts.lastHour < limits.maxPerHour &&
    counts.lastDay < limits.maxPerDay &&
    counts.open < MAX_OPEN_INCIDENT_TICKETS;
  if (normalOk) return { allow: true, viaCriticalException: false };
  if (grade === 'critical') {
    if (counts.lastDay < MAX_TICKETS_PER_DAY_CRITICAL_TOTAL) {
      return { allow: true, viaCriticalException: true };
    }
    return {
      allow: false,
      reason: `24시간 전체 합계 ${MAX_TICKETS_PER_DAY_CRITICAL_TOTAL}건 상한`,
    };
  }
  if (counts.lastHour >= limits.maxPerHour) {
    return { allow: false, reason: `1시간 ${limits.maxPerHour}건 상한` };
  }
  if (counts.lastDay >= limits.maxPerDay) {
    return { allow: false, reason: `24시간 ${limits.maxPerDay}건 상한` };
  }
  return { allow: false, reason: `미종료 자가 장애 티켓 ${MAX_OPEN_INCIDENT_TICKETS}건 상한` };
}

/** "자가 장애 티켓 상한 도달" 요약 알림은 24시간에 1회다. */
export function shouldSendSuppressedSummary(lastSentAt: number | null, now: number): boolean {
  return lastSentAt === null || now - lastSentAt >= DAY_MS;
}

/** 병합 코멘트는 지문당 1시간에 1건이다. */
export function shouldCommentOnMerge(lastCommentAt: number | null, now: number): boolean {
  return lastCommentAt === null || now - lastCommentAt >= MERGE_COMMENT_INTERVAL_MS;
}

/** 세대 2 초과(3번째부터)는 티켓은 만들되 AI 작업을 배정하지 않는다. */
export function aiAssignable(fixGeneration: number): boolean {
  return fixGeneration < MAX_FIX_GENERATION;
}

/** run 15회에 도달했는가 */
export function incidentRunLimitReached(runCount: number): boolean {
  return runCount >= INCIDENT_RUN_LIMIT;
}
