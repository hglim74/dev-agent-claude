import { describe, expect, it } from 'vitest';
import { formatStamp, parseStamp, selectKeep, selectRemove } from './retention.js';
import { nextSlot } from './service.js';

const H = 3_600_000;
const T0 = Date.UTC(2026, 0, 1, 0, 0, 0);

describe('백업 보관 규칙(14 7.1절)', () => {
  it('이름은 UTC 시각으로 왕복된다', () => {
    expect(parseStamp(formatStamp(T0 + 5_000))).toBe(T0 + 5_000);
    expect(parseStamp('manual-note')).toBeNull();
  });

  it('DB: 최근 8개 + 일별 14개 + 주별 8개만 남기고 해석 불가 이름은 지우지 않는다', () => {
    // 6시간 간격 60일치
    const names = Array.from({ length: 240 }, (_, i) => formatStamp(T0 + i * 6 * H));
    names.push('keep-me');
    const keep = selectKeep(names, { recent: 8, daily: 14, weekly: 8 });
    expect(keep.has('keep-me')).toBe(true);
    // 최근 8개
    for (const n of names.slice(232, 240)) expect(keep.has(n)).toBe(true);
    const removed = selectRemove(names, { recent: 8, daily: 14, weekly: 8 });
    expect(removed.length).toBeGreaterThan(150);
    expect(removed).not.toContain('keep-me');
    // 가장 오래된 것은 주별 8개 밖이라 지워진다
    expect(removed).toContain(names[0]);
  });

  it('다음 슬롯은 UTC 0·6·12·18시', () => {
    expect(nextSlot(T0)).toBe(T0 + 6 * H);
    expect(nextSlot(T0 + 17 * H)).toBe(T0 + 18 * H);
    expect(nextSlot(T0 + 19 * H)).toBe(T0 + 24 * H);
  });
});
