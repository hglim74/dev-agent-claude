import { describe, expect, it } from 'vitest';
import {
  applySeverityRaise,
  gradeAfterRepeats,
  gradeOf,
  importanceOf,
  moduleOfRoute,
  moduleOfStackFile,
  priorityOfGrade,
  raiseGrade,
  severityOf,
} from './grade.js';

describe('등급(21 5절)', () => {
  it('4x3 행렬', () => {
    const t = {
      S1: ['critical', 'critical', 'high'],
      S2: ['critical', 'high', 'medium'],
      S3: ['high', 'medium', 'low'],
      S4: ['medium', 'low', 'low'],
    } as const;
    for (const s of ['S1', 'S2', 'S3', 'S4'] as const) {
      (['I1', 'I2', 'I3'] as const).forEach((i, k) => expect(gradeOf(s, i)).toBe(t[s][k]));
    }
  });

  it('심각도: DET별 기준, 여러 조건이면 가장 높은 값', () => {
    expect(severityOf({ detector: 'DET-3' })).toBe('S1');
    expect(severityOf({ detector: 'DET-4' })).toBe('S1');
    expect(severityOf({ detector: 'DET-2' })).toBe('S2');
    expect(severityOf({ detector: 'DET-5' })).toBe('S2');
    expect(severityOf({ detector: 'DET-1', source: 'api' })).toBe('S3');
    expect(severityOf({ detector: 'DET-6' })).toBe('S3');
    expect(severityOf({ detector: 'DET-1', source: 'periodic', periodicRecovered: true })).toBe(
      'S4',
    );
    expect(severityOf({ detector: 'DET-1', jobFailed: true })).toBe('S2');
    expect(severityOf({ detector: 'DET-1', dbFailure: true })).toBe('S1');
    expect(severityOf({ detector: 'DET-1', module: 'auth' })).toBe('S1');
    expect(severityOf({ detector: 'DET-1', module: 'sandbox' })).toBe('S1');
    expect(severityOf({ detector: 'DET-2', jobFailed: true, module: 'tickets' })).toBe('S2');
  });

  it('중요도: 판별 불가는 I2', () => {
    expect(importanceOf('auth')).toBe('I1');
    expect(importanceOf('engine')).toBe('I1');
    expect(importanceOf('tickets')).toBe('I2');
    expect(importanceOf('notify')).toBe('I2');
    expect(importanceOf('dashboard')).toBe('I3');
    expect(importanceOf('cleanup')).toBe('I3');
    expect(importanceOf(null)).toBe('I2');
    expect(importanceOf('unknown-module')).toBe('I2');
  });

  it('경로·스택 파일 → 모듈', () => {
    expect(moduleOfRoute('/api/v1/dashboard')).toBe('dashboard');
    expect(moduleOfRoute('/api/v1/tickets/:ticket/approvals/:id/approve')).toBe('approvals');
    expect(moduleOfRoute('/api/v1/tickets/:ticket')).toBe('tickets');
    expect(moduleOfRoute('/api/v1/nothing')).toBeNull();
    expect(moduleOfStackFile('http/routes/dashboard')).toBe('dashboard');
    expect(moduleOfStackFile('http/auth/session')).toBe('auth');
    expect(moduleOfStackFile('adapters/sandbox/bwrap')).toBe('sandbox');
    expect(moduleOfStackFile('config/secrets/mask')).toBe('secrets');
    expect(moduleOfStackFile('engine/judge')).toBe('engine');
    expect(moduleOfStackFile(null)).toBeNull();
  });

  it('1시간 10회 이상이면 1단계 상향(긴급은 그대로)', () => {
    expect(gradeAfterRepeats('low', 9)).toBe('low');
    expect(gradeAfterRepeats('low', 10)).toBe('medium');
    expect(gradeAfterRepeats('critical', 100)).toBe('critical');
    expect(raiseGrade('medium')).toBe('high');
  });

  it('severityRaise는 올리기만 한다', () => {
    const cur = { severity: 'S3', importance: 'I3', grade: 'low' } as const;
    expect(applySeverityRaise(cur, 'S4')).toMatchObject({
      changed: false,
      grade: 'low',
      severity: 'S3',
    });
    expect(applySeverityRaise(cur, 'S3').changed).toBe(false);
    expect(applySeverityRaise(cur, null).changed).toBe(false);
    expect(applySeverityRaise(cur, 'S2')).toEqual({
      severity: 'S2',
      grade: 'medium',
      changed: true,
    });
    // 심각도가 올라도 등급이 그대로이면 changed=false이지만 심각도는 올라간다
    expect(
      applySeverityRaise({ severity: 'S4', importance: 'I3', grade: 'low' }, 'S3'),
    ).toMatchObject({
      severity: 'S3',
      changed: false,
    });
    // 현재 등급(관리자가 올린 값)보다 낮은 계산 결과는 등급을 내리지 않는다
    expect(
      applySeverityRaise({ severity: 'S3', importance: 'I3', grade: 'high' }, 'S2').grade,
    ).toBe('high');
  });

  it('등급 → 우선순위', () => {
    expect(priorityOfGrade('critical')).toBe('urgent');
    expect(priorityOfGrade('low')).toBe('low');
  });
});
