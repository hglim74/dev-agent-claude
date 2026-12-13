import { describe, expect, it } from 'vitest';
import {
  CapacityError,
  ClientErrorTracker,
  ConfigError,
  ExternalError,
  HealthFailureTracker,
  Http5xxTracker,
  InternalError,
  classifyError,
  detectOnBoot,
  evaluateDetection,
} from './detector.js';
import type { Detection } from './types.js';

const det = (over: Partial<Detection> = {}): Detection => ({
  detector: 'DET-1',
  errorClass: 'InternalError',
  message: 'm',
  ...over,
});

describe('분류·제외(21 3.2절)', () => {
  it('4개 분류와 정상 거부, 분류하지 않은 예외는 internal', () => {
    expect(classifyError(new InternalError('x'))).toBe('internal');
    expect(classifyError(new ExternalError('x', 503))).toBe('external');
    expect(classifyError(new ConfigError('x'))).toBe('config');
    expect(classifyError(new CapacityError('x'))).toBe('capacity');
    expect(classifyError(new Error('x'))).toBe('internal');
    expect(classifyError(Object.assign(new Error('x'), { code: 'ENOSPC' }))).toBe('capacity');
    expect(classifyError(Object.assign(new Error('x'), { code: 'SQLITE_FULL' }))).toBe('capacity');
    expect(classifyError(Object.assign(new Error('x'), { code: 'ETIMEDOUT' }))).toBe('external');
    expect(classifyError(Object.assign(new Error('x'), { code: 'EACCES' }))).toBe('config');
    expect(
      classifyError(Object.assign(new Error('x'), { code: 'ENOENT', syscall: 'spawn claude' })),
    ).toBe('config');
    expect(classifyError(Object.assign(new Error('x'), { statusCode: 409 }))).toBe('rejection');
  });

  it('대상 프로젝트 실패·사용량 한도·자원·설정은 감지하지 않는다', () => {
    for (const origin of [
      'target_project',
      'usage_limit',
      'resource_limit',
      'config_env',
      'normal_reject',
    ] as const) {
      expect(evaluateDetection(det({ origin })).detect).toBe(false);
    }
    expect(evaluateDetection(det(), new ExternalError('GitHub 503', 503))).toMatchObject({
      detect: false,
    });
    expect(evaluateDetection(det(), Object.assign(new Error('x'), { code: 'ENOSPC' })).detect).toBe(
      false,
    );
    expect(
      evaluateDetection(det({ origin: 'external_service', errorClass: 'ExternalError' })).detect,
    ).toBe(false);
  });

  it('외부 응답을 처리하다 난 코드 오류(TypeError)와 일반 예외는 감지한다', () => {
    expect(
      evaluateDetection(
        det({ origin: 'external_service', errorClass: 'TypeError' }),
        new TypeError('x'),
      ).detect,
    ).toBe(true);
    expect(evaluateDetection(det(), new Error('boom')).detect).toBe(true);
    expect(evaluateDetection(det()).detect).toBe(true);
  });
});

describe('DET-5', () => {
  const ev = (at: number, route = '/api/v1/a', over = {}) => ({
    at,
    method: 'GET',
    route,
    status: 500,
    errorClass: 'InternalError',
    ...over,
  });
  it('5분 창에서 10건 이상이면 한 번만 알린다', () => {
    const t = new Http5xxTracker();
    let got: Detection | null = null;
    for (let i = 0; i < 9; i++) expect(t.record(ev(i * 1000))).toBeNull();
    got = t.record(ev(9000));
    expect(got).toMatchObject({ detector: 'DET-5', route: '/api/v1/a', method: 'GET' });
    expect(got?.fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(t.record(ev(10_000))).toBeNull();
  });
  it('창 밖의 건수·/healthz·계정 없음 503은 세지 않는다', () => {
    const t = new Http5xxTracker();
    for (let i = 0; i < 9; i++) t.record(ev(i));
    expect(t.record(ev(6 * 60_000))).toBeNull();
    const u = new Http5xxTracker();
    for (let i = 0; i < 20; i++) expect(u.record(ev(i, '/healthz'))).toBeNull();
    for (let i = 0; i < 20; i++)
      expect(u.record(ev(i, '/api/v1/auth', { status: 503, noAccount: true }))).toBeNull();
    for (let i = 0; i < 20; i++) expect(u.record(ev(i, '/api/v1/a', { status: 404 }))).toBeNull();
  });
});

describe('DET-4·DET-6·DET-2/3', () => {
  it('상태 점검 연속 3회 실패, 성공하면 다시 센다', () => {
    const t = new HealthFailureTracker();
    expect(t.record(false, 1)).toBeNull();
    expect(t.record(false, 2)).toBeNull();
    expect(t.record(true, 3)).toBeNull();
    expect(t.record(false, 4)).toBeNull();
    expect(t.record(false, 5)).toBeNull();
    expect(t.record(false, 6)).toMatchObject({ detector: 'DET-4' });
    expect(t.record(false, 7)).toBeNull();
  });
  it('화면 예외: 같은 지문 10분에 3건', () => {
    const t = new ClientErrorTracker();
    const e = (at: number) => ({ at, errorClass: 'ClientError', message: 'm' });
    expect(t.record('fp', e(0))).toBeNull();
    expect(t.record('fp', e(1000))).toBeNull();
    expect(t.record('fp', e(2000))).toMatchObject({ detector: 'DET-6' });
    expect(t.record('fp2', e(3000))).toBeNull();
    const u = new ClientErrorTracker();
    u.record('fp', e(0));
    u.record('fp', e(1000));
    expect(u.record('fp', e(11 * 60_000))).toBeNull();
  });
  it('크래시: 호스트 재부팅은 제외, 10분에 3회면 DET-3도', () => {
    const base = { at: 1_000_000, previousCrashed: true, hostRebooted: false };
    expect(
      detectOnBoot({ ...base, recentAbnormalRestarts: [base.at] }).map((d) => d.detector),
    ).toEqual(['DET-2']);
    expect(
      detectOnBoot({ ...base, hostRebooted: true, recentAbnormalRestarts: [base.at] }),
    ).toEqual([]);
    expect(detectOnBoot({ ...base, previousCrashed: false, recentAbnormalRestarts: [] })).toEqual(
      [],
    );
    expect(
      detectOnBoot({
        ...base,
        recentAbnormalRestarts: [base.at - 500_000, base.at - 100_000, base.at],
      }).map((d) => d.detector),
    ).toEqual(['DET-3', 'DET-2']);
    expect(
      detectOnBoot({
        ...base,
        recentAbnormalRestarts: [base.at - 900_000, base.at - 100_000, base.at],
      }).map((d) => d.detector),
    ).toEqual(['DET-2']);
  });
});
