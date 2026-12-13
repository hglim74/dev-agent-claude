import { describe, expect, it } from 'vitest';
import {
  computeFingerprint,
  computeRouteFingerprint,
  normalizeMessage,
  serverFrames,
} from './fingerprint.js';

const stackA = `TypeError: x is undefined
    at buildStats (/home/u/project/dev-agent-claude/apps/server/src/http/routes/dashboard.ts:120:15)
    at handler (/home/u/project/dev-agent-claude/apps/server/src/http/routes/dashboard.ts:44:3)
    at node:internal/process/task_queues:95:5
    at fn (/home/u/project/dev-agent-claude/node_modules/fastify/lib/route.js:10:2)
    at async Object.run (file:///home/u/project/dev-agent-claude/apps/server/src/workflows/x.ts:9:1)`;
const stackB = stackA.replaceAll(':120:15', ':999:1').replaceAll(':44:3', ':50:9');

describe('오류 지문(21 4.2절)', () => {
  it('정규화: 숫자·ULID·해시·경로·따옴표 안 값을 ?로 바꾼다', () => {
    const m = normalizeMessage(
      'ticket 01HZX3K8M2N4P5Q6R7S8T9V0WX "abc" failed at /home/u/a/b.ts sha deadbeef1234 after 30 ms',
    );
    expect(m).toBe('ticket ? ? failed at ? sha ? after ? ms');
  });

  it('서버 코드의 상위 프레임만 뽑는다(node:·node_modules 제외, 줄 번호 없음)', () => {
    const f = serverFrames(stackA, 3);
    expect(f.map((x) => `${x.file}:${x.fn}`)).toEqual([
      'http/routes/dashboard:buildStats',
      'http/routes/dashboard:handler',
      'workflows/x:Object.run',
    ]);
  });

  it('줄 번호·값이 달라도 같은 지문, 종류·클래스·메시지가 다르면 다른 지문', () => {
    const base = {
      detector: 'DET-1',
      errorClass: 'TypeError',
      message: 'bad id 12',
      stack: stackA,
    };
    const same = computeFingerprint({ ...base, message: 'bad id 99', stack: stackB });
    expect(computeFingerprint(base)).toBe(same);
    expect(computeFingerprint(base)).toMatch(/^[0-9a-f]{64}$/);
    expect(computeFingerprint({ ...base, detector: 'DET-6' })).not.toBe(same);
    expect(computeFingerprint({ ...base, errorClass: 'RangeError' })).not.toBe(same);
    expect(computeFingerprint({ ...base, message: 'other thing' })).not.toBe(same);
    expect(computeFingerprint({ ...base, stack: undefined })).not.toBe(same);
  });

  it('DET-5 지문은 메서드+경로 템플릿+오류 클래스', () => {
    const a = computeRouteFingerprint('get', '/api/v1/x/:id', 'InternalError');
    expect(a).toBe(computeRouteFingerprint('GET', '/api/v1/x/:id', 'InternalError'));
    expect(a).not.toBe(computeRouteFingerprint('POST', '/api/v1/x/:id', 'InternalError'));
  });
});
