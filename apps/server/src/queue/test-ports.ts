import { PORT_SLOT_COUNT } from './limits.js';

// 19 9절: 병렬 시험의 포트 충돌 방지. 작업마다 번호 n(0~15)을 주고 `20000 + 100n` ~ `20099 + 100n`을 쓰게 한다.
// 전체 범위는 20000~21599다.

export const TEST_PORT_START = 20_000;
export const TEST_PORT_COUNT = 100;
export const TEST_PORT_END = TEST_PORT_START + PORT_SLOT_COUNT * TEST_PORT_COUNT - 1;

export interface PortRange {
  slot: number;
  portBase: number;
  portEnd: number;
  portCount: number;
}

export function portRangeOfSlot(slot: number): PortRange {
  if (!Number.isInteger(slot) || slot < 0 || slot >= PORT_SLOT_COUNT) {
    throw new RangeError(`시험 포트 번호는 0~${PORT_SLOT_COUNT - 1}여야 합니다: ${slot}`);
  }
  const portBase = TEST_PORT_START + TEST_PORT_COUNT * slot;
  return { slot, portBase, portEnd: portBase + TEST_PORT_COUNT - 1, portCount: TEST_PORT_COUNT };
}

/** 이어하기 프롬프트(5.3절)에 다시 넘길 범위. 포트 번호가 없는 작업은 null */
export function portRangeOfJob(job: { portSlot: number | null }): PortRange | null {
  return job.portSlot === null ? null : portRangeOfSlot(job.portSlot);
}

/** 사용 중(`listening`)인 포트가 하나라도 있는 번호인가 */
export function slotHasListeningPort(slot: number, listening: ReadonlySet<number>): boolean {
  if (listening.size === 0) return false;
  const r = portRangeOfSlot(slot);
  for (let p = r.portBase; p <= r.portEnd; p++) if (listening.has(p)) return true;
  return false;
}

/**
 * 다른 작업이 쥐지 않았고 범위 안에 열린 포트가 없는 가장 작은 번호. 없으면 null.
 * 범위 안에 이미 열린 포트가 있으면 다음 번호를 쓴다(19 9절).
 */
export function pickTestPortSlot(
  used: Iterable<number | null>,
  listening: ReadonlySet<number> = new Set(),
): number | null {
  const taken = new Set<number>();
  for (const u of used) if (u !== null) taken.add(u);
  for (let i = 0; i < PORT_SLOT_COUNT; i++) {
    if (taken.has(i)) continue;
    if (slotHasListeningPort(i, listening)) continue;
    return i;
  }
  return null;
}
