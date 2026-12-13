import type { Grade } from '@devserver/shared';
import { HOUR_MS, DAY_MS } from './rate-limit.js';
import { gradeLabel } from './grade.js';

// 21 5.3·5.4절: 등급별 알림 채널·시점·재알림. 채널 자체(앱 내·푸시·Slack)는 `notify/rules.ts`의
// `channelsFor('incident', grade)`가 정하고, 여기서는 재알림 간격과 알림 문구를 정한다.

export type NextAction = '자동 처리 중' | '승인 필요' | '조치 필요';

export interface RealertRule {
  /** 첫 알림(또는 직전 재알림) 뒤 다음 재알림까지 */
  intervalMs: number;
  /** `intervalMs`로 보내는 횟수 */
  count: number;
  /** 그 뒤의 반복 간격(없으면 더 보내지 않음) */
  thereafterMs: number | null;
}

/** 등급별 재알림. 미확인(`ackedAt` 없음)일 때만 보낸다. */
export const REALERT_RULES: Record<Grade, RealertRule | null> = {
  critical: { intervalMs: 30 * 60_000, count: 6, thereafterMs: DAY_MS },
  high: { intervalMs: 4 * HOUR_MS, count: 3, thereafterMs: null },
  // 보통: 승인 대기 24시간 후 1회
  medium: { intervalMs: DAY_MS, count: 1, thereafterMs: null },
  low: null,
};

/**
 * `sentCount`번 재알림을 보낸 뒤 다음 재알림 시각. 더 보내지 않으면 null.
 * `baseAt`은 마지막으로 알린 시각(첫 알림이면 생성·등급 상향 시각)이다.
 */
export function nextRealertAt(grade: Grade, sentCount: number, baseAt: number): number | null {
  const r = REALERT_RULES[grade];
  if (!r) return null;
  if (sentCount < r.count) return baseAt + r.intervalMs;
  return r.thereafterMs === null ? null : baseAt + r.thereafterMs;
}

/** 알림에 넣는 "다음 행동" */
export function nextActionOf(
  grade: Grade,
  opts: { setup?: boolean; autoApply?: boolean } = {},
): NextAction {
  if (opts.setup) return '조치 필요';
  if (grade === 'low' && opts.autoApply !== false) return '자동 처리 중';
  return '승인 필요';
}

export interface IncidentNoticeInput {
  grade: Grade;
  ticketKey: string;
  title: string;
  occurrences: number;
  next: NextAction;
  /** 재알림 순번(0이면 첫 알림) */
  realert?: number;
}

/** 알림 제목(앱 내·푸시·Slack 본문의 한 줄). 등급, 티켓키, 제목, 발생 횟수, 다음 행동을 담는다. */
export function incidentNoticeTitle(i: IncidentNoticeInput): string {
  const head =
    i.realert && i.realert > 0
      ? `[${gradeLabel(i.grade)}·재알림 ${i.realert}]`
      : `[${gradeLabel(i.grade)}]`;
  return `${head} ${i.ticketKey} ${i.title} (발생 ${i.occurrences}회) — ${i.next}`;
}

/** 첫 알림 때 앱 내 알림만 보내는 등급 */
export function isInAppOnly(grade: Grade): boolean {
  return grade === 'low';
}

/** 등급 변경(올림)은 그 등급의 알림을 다시 보낸다. 내리면 보내지 않는다. */
export function shouldRenotifyOnGradeChange(from: Grade, to: Grade): boolean {
  const order: Grade[] = ['low', 'medium', 'high', 'critical'];
  return order.indexOf(to) > order.indexOf(from);
}

/** "확인"을 받을 수 있는 등급: `critical`·`high`만(12 11.6절) */
export function isAckable(grade: Grade | null): boolean {
  return grade === 'critical' || grade === 'high';
}

export function suppressedSummaryTitle(count: number): string {
  return `자가 장애 티켓 상한 도달: 보류 ${count}건`;
}
