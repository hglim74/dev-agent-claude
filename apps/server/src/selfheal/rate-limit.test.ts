import { describe, expect, it } from 'vitest';
import {
  DAY_MS,
  aiAssignable,
  decideCreation,
  incidentRunLimitReached,
  shouldCommentOnMerge,
  shouldSendSuppressedSummary,
} from './rate-limit.js';
import {
  nextActionOf,
  nextRealertAt,
  incidentNoticeTitle,
  isAckable,
  shouldRenotifyOnGradeChange,
} from './notify-rules.js';

const L = { maxPerHour: 3, maxPerDay: 10 };

describe('생성 상한(21 4.3절)', () => {
  it('일반: 1시간 3건·24시간 10건·미종료 10건', () => {
    expect(decideCreation('low', { lastHour: 2, lastDay: 2, open: 2 }, L)).toEqual({
      allow: true,
      viaCriticalException: false,
    });
    expect(decideCreation('low', { lastHour: 3, lastDay: 3, open: 3 }, L)).toMatchObject({
      allow: false,
    });
    expect(decideCreation('low', { lastHour: 0, lastDay: 10, open: 3 }, L)).toMatchObject({
      allow: false,
    });
    expect(decideCreation('medium', { lastHour: 0, lastDay: 0, open: 10 }, L)).toMatchObject({
      allow: false,
    });
  });

  it('긴급 예외: 상한과 별개로 24시간 전체 합계 20건까지', () => {
    expect(decideCreation('critical', { lastHour: 3, lastDay: 10, open: 10 }, L)).toEqual({
      allow: true,
      viaCriticalException: true,
    });
    expect(decideCreation('critical', { lastHour: 3, lastDay: 19, open: 4 }, L)).toMatchObject({
      allow: true,
    });
    expect(decideCreation('critical', { lastHour: 3, lastDay: 20, open: 4 }, L)).toMatchObject({
      allow: false,
    });
    expect(decideCreation('high', { lastHour: 3, lastDay: 10, open: 10 }, L)).toMatchObject({
      allow: false,
    });
  });

  it('요약 알림 24시간 1회·병합 코멘트 1시간 1건·세대·run 상한', () => {
    expect(shouldSendSuppressedSummary(null, 1)).toBe(true);
    expect(shouldSendSuppressedSummary(0, DAY_MS - 1)).toBe(false);
    expect(shouldSendSuppressedSummary(0, DAY_MS)).toBe(true);
    expect(shouldCommentOnMerge(null, 5)).toBe(true);
    expect(shouldCommentOnMerge(0, 3_599_999)).toBe(false);
    expect(aiAssignable(0)).toBe(true);
    expect(aiAssignable(1)).toBe(true);
    expect(aiAssignable(2)).toBe(false);
    expect(incidentRunLimitReached(14)).toBe(false);
    expect(incidentRunLimitReached(15)).toBe(true);
  });
});

describe('등급별 알림(21 5.3·5.4절)', () => {
  const T0 = 1_000;
  it('긴급: 30분 간격 6회, 이후 24시간마다', () => {
    expect(nextRealertAt('critical', 0, T0)).toBe(T0 + 30 * 60_000);
    expect(nextRealertAt('critical', 5, T0)).toBe(T0 + 30 * 60_000);
    expect(nextRealertAt('critical', 6, T0)).toBe(T0 + DAY_MS);
  });
  it('높음: 4시간 3회, 보통: 24시간 후 1회, 낮음: 없음', () => {
    expect(nextRealertAt('high', 2, T0)).toBe(T0 + 4 * 3_600_000);
    expect(nextRealertAt('high', 3, T0)).toBeNull();
    expect(nextRealertAt('medium', 0, T0)).toBe(T0 + DAY_MS);
    expect(nextRealertAt('medium', 1, T0)).toBeNull();
    expect(nextRealertAt('low', 0, T0)).toBeNull();
  });
  it('다음 행동·문구·확인 가능 등급·상향 재알림', () => {
    expect(nextActionOf('low')).toBe('자동 처리 중');
    expect(nextActionOf('low', { autoApply: false })).toBe('승인 필요');
    expect(nextActionOf('high')).toBe('승인 필요');
    expect(nextActionOf('critical', { setup: true })).toBe('조치 필요');
    expect(
      incidentNoticeTitle({
        grade: 'high',
        ticketKey: 'DEV-1',
        title: 't',
        occurrences: 3,
        next: '승인 필요',
      }),
    ).toBe('[높음] DEV-1 t (발생 3회) — 승인 필요');
    expect(isAckable('critical')).toBe(true);
    expect(isAckable('medium')).toBe(false);
    expect(shouldRenotifyOnGradeChange('low', 'medium')).toBe(true);
    expect(shouldRenotifyOnGradeChange('high', 'low')).toBe(false);
  });
});
