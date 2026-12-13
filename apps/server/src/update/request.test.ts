import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { getTestRoot } from '../../test/harness/test-root.js';
import {
  nextTag,
  readObserve,
  readUpdateRequest,
  writeObserve,
  writeUpdateRequest,
  type UpdateRequest,
} from './request.js';
import { readOutage, readUpdateStatus, recoveryActionFor, type UpdateStatus } from './status.js';

let n = 0;
function tmp(): string {
  const d = path.join(getTestRoot().root, `upd-${++n}`);
  fs.mkdirSync(d, { recursive: true });
  return d;
}

const REQ: UpdateRequest = {
  version: 1,
  requestId: 'r1',
  from: 'a'.repeat(40),
  to: 'b'.repeat(40),
  tag: 'devserver-v1.4.3',
  mode: 'auto',
  approver: null,
  ticketId: 't1',
  hasMigration: false,
  requestedAt: 1,
};

describe('update/request.json·observe.json', () => {
  it('쓰기 → 읽기 왕복, 파일 권한 0600', () => {
    const root = tmp();
    writeUpdateRequest(root, REQ);
    expect(readUpdateRequest(root)).toEqual(REQ);
    const mode = fs.statSync(path.join(root, 'update', 'request.json')).mode & 0o777;
    expect(mode).toBe(0o600);
    expect(fs.readdirSync(path.join(root, 'update')).some((n) => n.endsWith('.tmp'))).toBe(false);
  });

  it('형식 검증: 잘못된 태그·commit·알 수 없는 키는 쓰지 않는다', () => {
    const root = tmp();
    expect(() => writeUpdateRequest(root, { ...REQ, tag: 'v1.4.3' })).toThrow();
    expect(() => writeUpdateRequest(root, { ...REQ, to: 'not-a-sha' })).toThrow();
    expect(() => writeUpdateRequest(root, { ...REQ, extra: 1 } as UpdateRequest)).toThrow();
    expect(() => writeUpdateRequest(root, { ...REQ, tag: 'devserver-v1.4.3; rm -rf /' })).toThrow();
    expect(fs.existsSync(path.join(root, 'update', 'request.json'))).toBe(false);
  });

  it('깨진 파일은 null', () => {
    const root = tmp();
    fs.mkdirSync(path.join(root, 'update'));
    fs.writeFileSync(path.join(root, 'update', 'request.json'), '{oops');
    expect(readUpdateRequest(root)).toBeNull();
  });

  it('observe.json 왕복', () => {
    const root = tmp();
    const o = {
      version: 1 as const,
      requestId: 'r1',
      events: [
        { kind: 'fingerprint_recurred' as const, fingerprint: 'f', ticketKey: 'DEV-1', at: 5 },
      ],
    };
    writeObserve(root, o);
    expect(readObserve(root)).toEqual(o);
  });

  it('다음 태그: 실행 버전의 patch +1, 이미 있으면 건너뜀', () => {
    expect(nextTag('1.4.2')).toBe('devserver-v1.4.3');
    expect(nextTag('v1.4.2')).toBe('devserver-v1.4.3');
    expect(nextTag('1.4.2', ['devserver-v1.4.3', 'devserver-v1.4.4'])).toBe('devserver-v1.4.5');
    expect(nextTag('weird')).toBe('devserver-v0.0.1');
  });
});

describe('status.json·outage.json 읽기와 복구 방향(21 8.3절)', () => {
  const st = (over: Partial<UpdateStatus>): UpdateStatus => ({
    version: 1,
    requestId: 'r1',
    step: 2,
    phase: 'running',
    result: null,
    failureSummary: null,
    previousReleasePath: null,
    backupPath: null,
    hasMigration: false,
    waitRetryCount: 0,
    dispatchWasPaused: false,
    fromVersion: null,
    toVersion: null,
    switchedAt: null,
    updatedAt: 1,
    ...over,
  });

  it('없는·깨진 파일은 null, 기본값을 채운다', () => {
    const root = tmp();
    expect(readUpdateStatus(root)).toBeNull();
    fs.mkdirSync(path.join(root, 'update'));
    fs.writeFileSync(
      path.join(root, 'update', 'status.json'),
      JSON.stringify({ version: 1, requestId: 'r', step: 3, phase: 'running', updatedAt: 9 }),
    );
    expect(readUpdateStatus(root)).toMatchObject({ step: 3, result: null, hasMigration: false });
    fs.writeFileSync(path.join(root, 'update', 'status.json'), JSON.stringify({ step: 99 }));
    expect(readUpdateStatus(root)).toBeNull();
    expect(readOutage(root)).toBeNull();
  });

  it('전환(6단계) 전이면 중단 처리, 후면 7단계부터 다시', () => {
    expect(recoveryActionFor(null)).toEqual({ kind: 'none' });
    expect(recoveryActionFor(st({ step: 3 }))).toEqual({ kind: 'abort_before_switch' });
    expect(recoveryActionFor(st({ step: 6, switchedAt: null }))).toEqual({
      kind: 'abort_before_switch',
    });
    expect(recoveryActionFor(st({ step: 6, switchedAt: 5 }))).toEqual({ kind: 'resume_checks' });
    expect(recoveryActionFor(st({ step: 8 }))).toEqual({ kind: 'resume_checks' });
    expect(recoveryActionFor(st({ phase: 'finished', result: 'applied' }))).toEqual({
      kind: 'record_result',
      result: 'applied',
    });
  });
});
