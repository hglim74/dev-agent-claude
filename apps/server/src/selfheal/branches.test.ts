import { describe, expect, it } from 'vitest';
import {
  ClientErrorTracker,
  Http5xxTracker,
  classifyError,
  evaluateDetection,
} from './detector.js';
import { serverFrames, topServerFile } from './fingerprint.js';
import { higherSeverity, moduleOfRoute, moduleOfStackFile, severityOf } from './grade.js';
import { buildIncidentDescription, fenceSafe, incidentTitle } from './ticket-factory.js';
import { Masker } from '../config/secrets/index.js';

describe('스택 파싱', () => {
  it('함수 이름이 없는 프레임·async 접두어·file:// 경로·js 확장자', () => {
    const f = serverFrames(
      [
        'Error: x',
        '    at /srv/app/apps/server/src/a/b.js:1:2',
        '    at async run (file:///srv/app/apps/server/src/c/d.mjs:3:4)',
        '    at other (/srv/lib/not-server.ts:1:1)',
        '    at plain (/srv/app/apps/server/src/e/f.ts:5)',
      ].join('\n'),
      5,
    );
    expect(f).toEqual([
      { file: 'a/b', fn: '<anonymous>' },
      { file: 'c/d', fn: 'run' },
      { file: 'e/f', fn: 'plain' },
    ]);
    expect(serverFrames(undefined)).toEqual([]);
    expect(topServerFile('Error: x\n    at node:internal/x:1:1')).toBeNull();
    expect(topServerFile(undefined)).toBeNull();
  });
});

describe('등급 도우미 분기', () => {
  it('모듈 매핑', () => {
    expect(moduleOfRoute('/')).toBeNull();
    expect(moduleOfRoute('/api/v1/:id')).toBeNull();
    expect(moduleOfRoute('/api/v1/incidents')).toBe('selfheal');
    expect(moduleOfRoute('/api/v1/jobs/x')).toBe('queue');
    expect(moduleOfStackFile('http/routes')).toBeNull();
    expect(moduleOfStackFile('http/other')).toBeNull();
    expect(moduleOfStackFile('adapters/git/x')).toBe('adapters');
    expect(moduleOfStackFile('config/x')).toBeNull();
    expect(moduleOfStackFile('workflows')).toBeNull();
    expect(moduleOfStackFile('workflows/dialog-service')).toBe('approvals');
    expect(moduleOfStackFile('workflows/ticket-core')).toBe('tickets');
    expect(moduleOfStackFile('workflows/onboarding')).toBe('projects');
    expect(moduleOfStackFile('workflows/spec-edit')).toBe('spec');
    expect(moduleOfStackFile('workflows/zzz')).toBeNull();
    expect(moduleOfStackFile('')).toBeNull();
  });
  it('심각도 비교', () => {
    expect(higherSeverity('S1', 'S3')).toBe('S1');
    expect(higherSeverity('S3', 'S1')).toBe('S1');
    expect(severityOf({ detector: 'DET-1', dbFailure: true, module: 'tickets' })).toBe('S1');
    expect(severityOf({ detector: 'DET-1', module: 'tickets' })).toBe('S3');
  });
});

describe('감지기 분기', () => {
  it('분류: 객체가 아닌 값, 이름으로 구분하는 거부, 설정 코드', () => {
    expect(classifyError('문자열')).toBe('internal');
    expect(classifyError(null)).toBe('internal');
    expect(classifyError(Object.assign(new Error('x'), { name: 'ZodError' }))).toBe('rejection');
    expect(classifyError(Object.assign(new Error('x'), { name: 'ApiError' }))).toBe('rejection');
    expect(classifyError(Object.assign(new Error('x'), { name: 'ServiceError' }))).toBe(
      'rejection',
    );
    expect(classifyError(Object.assign(new Error('x'), { code: 'EPERM' }))).toBe('config');
  });
  it('err 인자로 제외 사유를 가린다', () => {
    const d = { detector: 'DET-1' as const, errorClass: 'E', message: 'm' };
    expect(evaluateDetection(d, Object.assign(new Error('x'), { statusCode: 404 }))).toMatchObject({
      detect: false,
      reason: '정상 거부',
    });
    expect(evaluateDetection(d, Object.assign(new Error('x'), { code: 'EACCES' }))).toMatchObject({
      detect: false,
      reason: '설정·환경 오류',
    });
    // 외부 호출 응답을 처리하다 난 TypeError는 코드 오류다(네트워크 코드가 붙어도 감지)
    expect(
      evaluateDetection(d, Object.assign(new TypeError('x'), { code: 'ECONNRESET' })).detect,
    ).toBe(true);
  });
  it('DET-5: 창 밖 기록 정리, 경로가 여럿이면 가장 많은 경로, 오류 클래스 최다', () => {
    const t = new Http5xxTracker();
    const ev = (at: number, route: string, errorClass = 'InternalError') => ({
      at,
      method: 'GET',
      route,
      status: 502,
      errorClass,
    });
    t.record(ev(0, '/api/v1/old'));
    for (let i = 0; i < 5; i++) t.record(ev(400_000 + i, '/api/v1/b', 'RangeError'));
    for (let i = 0; i < 2; i++) t.record(ev(400_100 + i, '/api/v1/c'));
    t.record(ev(400_200, '/api/v1/b', 'RangeError'));
    t.record(ev(400_300, '/api/v1/b', 'TypeError'));
    const det = t.record(ev(400_400, '/api/v1/c'));
    expect(det).toMatchObject({ detector: 'DET-5', route: '/api/v1/b', errorClass: 'RangeError' });
  });
  it('DET-5: 같은 지문 알림 뒤 5분이 지나면 다시 알린다', () => {
    const t = new Http5xxTracker();
    const ev = (at: number) => ({
      at,
      method: 'GET',
      route: '/x',
      status: 500,
      errorClass: 'InternalError',
    });
    for (let i = 0; i < 10; i++) t.record(ev(i));
    for (let i = 0; i < 9; i++) t.record(ev(400_000 + i));
    expect(t.record(ev(400_100))).not.toBeNull();
  });
  it('DET-6: 알린 뒤 10분이 지나기 전에는 다시 알리지 않고, 지나면 다시 알린다', () => {
    const t = new ClientErrorTracker();
    const e = (at: number) => ({ at, errorClass: 'C', message: 'm' });
    t.record('f', e(0));
    t.record('f', e(1));
    expect(t.record('f', e(2))).not.toBeNull();
    expect(t.record('f', e(3))).toBeNull();
    t.record('f', e(700_000));
    t.record('f', e(700_001));
    expect(t.record('f', e(700_002))).not.toBeNull();
  });
});

describe('티켓 문구', () => {
  it('제목 120자 제한, 펜스 치환', () => {
    expect(incidentTitle('E', 'x'.repeat(300)).length).toBe(120);
    expect(incidentTitle('E', 'm')).toBe('[자가장애] E: m');
    expect(fenceSafe('a```b````c')).toBe("a'''b'''c");
  });
  it('requestId·jobId·긴 로그 줄·20,000자 제한', () => {
    const logs = Array.from({ length: 50 }, () => 'y'.repeat(500));
    const text = buildIncidentDescription({
      detection: {
        detector: 'DET-1',
        errorClass: 'E',
        message: 'm',
        stack: 'x'.repeat(20_000),
        requestId: 'req-1',
        jobId: 'job-1',
        route: '/api/v1/x',
        method: 'GET',
        logLines: logs,
      },
      fingerprint: 'f'.repeat(64),
      version: { tag: '1', commit: null },
      firstAt: 0,
      lastAt: 0,
      count: 1,
      masker: new Masker([]),
    });
    expect(text).toContain('requestId: req-1');
    expect(text).toContain('jobId: job-1');
    expect(text).toContain('GET /api/v1/x');
    expect(text).toContain('서버 버전: 1\n');
    expect(text.length).toBeLessThanOrEqual(20_000);
    expect(text.endsWith('```')).toBe(true);
  });
});
