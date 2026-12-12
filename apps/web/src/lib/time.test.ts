import { describe, expect, it } from 'vitest';
import { badgeCount, formatDateTime, formatRelative } from './time';

describe('time', () => {
  const now = new Date(2026, 11, 13, 12, 0, 0).getTime();
  it('24시간 이내는 상대 시각', () => {
    expect(formatRelative(now - 10_000, now)).toBe('방금');
    expect(formatRelative(now - 3 * 60_000, now)).toBe('3분 전');
    expect(formatRelative(now - 5 * 3600_000, now)).toBe('5시간 전');
  });
  it('그 밖은 MM-DD HH:mm', () => {
    const at = new Date(2026, 11, 1, 9, 5).getTime();
    expect(formatDateTime(at)).toBe('12-01 09:05');
    expect(formatRelative(at, now)).toBe('12-01 09:05');
  });
  it('100 이상은 99+', () => {
    expect(badgeCount(3)).toBe('3');
    expect(badgeCount(99)).toBe('99');
    expect(badgeCount(100)).toBe('99+');
  });
});
