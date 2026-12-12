import { describe, expect, it } from 'vitest';
import { parseProcNetTcp } from '../adapters/host/listening-ports.js';
import {
  TEST_PORT_END,
  pickTestPortSlot,
  portRangeOfJob,
  portRangeOfSlot,
  slotHasListeningPort,
} from './test-ports.js';

describe('시험 포트 (19 9절)', () => {
  it('번호 n은 20000+100n ~ 20099+100n이고 전체는 20000~21599', () => {
    expect(portRangeOfSlot(0)).toMatchObject({ portBase: 20000, portEnd: 20099, portCount: 100 });
    expect(portRangeOfSlot(15)).toMatchObject({ portBase: 21500, portEnd: 21599 });
    expect(TEST_PORT_END).toBe(21599);
    expect(() => portRangeOfSlot(16)).toThrow(RangeError);
    expect(() => portRangeOfSlot(-1)).toThrow(RangeError);
  });

  it('이어하기용 범위는 작업의 번호에서 같은 값으로 다시 만든다', () => {
    expect(portRangeOfJob({ portSlot: 3 })).toEqual(portRangeOfSlot(3));
    expect(portRangeOfJob({ portSlot: null })).toBeNull();
  });

  it('가장 작은 빈 번호를 쓰고 실행 중 작업과 겹치지 않는다', () => {
    expect(pickTestPortSlot([])).toBe(0);
    expect(pickTestPortSlot([0, null, 2])).toBe(1);
    expect(pickTestPortSlot(Array.from({ length: 16 }, (_, i) => i))).toBeNull();
  });

  it('범위 안에 열린 포트가 있으면 다음 번호를 쓴다', () => {
    const listening = new Set([20050, 20150]);
    expect(slotHasListeningPort(0, listening)).toBe(true);
    expect(slotHasListeningPort(2, listening)).toBe(false);
    expect(pickTestPortSlot([], listening)).toBe(2);
    expect(pickTestPortSlot([], new Set([20099, 20100]))).toBe(2);
    expect(pickTestPortSlot([], new Set([19999, 21600]))).toBe(0);
  });

  it('/proc/net/tcp에서 LISTEN 포트만 읽는다', () => {
    const text = [
      '  sl  local_address rem_address   st tx_queue rx_queue',
      '   0: 0100007F:4E20 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000',
      '   1: 0100007F:4E21 0100007F:9999 01 00000000:00000000 00:00000000 00000000  1000',
      '   2: 00000000:0050 00000000:0000 0A 00000000:00000000 00:00000000 00000000  0',
    ].join('\n');
    expect(parseProcNetTcp(text)).toEqual([20000, 80]);
  });
});
