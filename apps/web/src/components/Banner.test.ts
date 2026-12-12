import { describe, expect, it } from 'vitest';
import type { SystemStatus } from '../api/types';
import { computeBanners } from './Banner';

const base: SystemStatus = {
  dispatchPaused: false,
  aiBlocked: null,
  limit: null,
  resourcePaused: 0,
  disk: { freeBytes: 1, blocked: false },
};

describe('computeBanners (13 3절 우선순위)', () => {
  const now = Date.UTC(2026, 11, 13, 0, 0);
  it('아무 조건도 없으면 비어 있다', () => {
    expect(computeBanners('open', base, now)).toEqual([]);
    expect(computeBanners('open', undefined, now)).toEqual([]);
  });
  it('연결 끊김 → 반영 → 디스크 → AI → 일시중지 → 한도 → 자원 순', () => {
    const all: SystemStatus = {
      ...base,
      applying: true,
      disk: { freeBytes: 0, blocked: true },
      aiBlocked: { reason: 'x', since: 1 },
      dispatchPaused: true,
      limit: { resumeAt: now + 1000, detectedAt: now },
      resourcePaused: 2,
    };
    expect(computeBanners('down', all, now).map((b) => b.key)).toEqual([
      'disconnected',
      'applying',
      'disk',
      'ai',
      'dispatch',
      'limit',
      'resource',
    ]);
  });
  it('이동 경로: 디스크는 S-26, 자원은 S-25', () => {
    const b = computeBanners(
      'open',
      { ...base, disk: { freeBytes: 0, blocked: true }, resourcePaused: 1 },
      now,
    );
    expect(b.find((x) => x.key === 'disk')?.to).toBe('/system/cleanup');
    expect(b.find((x) => x.key === 'resource')?.to).toBe('/system/resources');
  });
  it('429 too_many_streams 안내', () => {
    expect(computeBanners('too_many_streams', base, now)[0]?.key).toBe('streams');
  });
});
