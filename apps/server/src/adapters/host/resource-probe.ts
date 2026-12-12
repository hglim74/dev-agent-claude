import { readFile } from 'node:fs/promises';
import os from 'node:os';

// TP-3·TP-7: 자원 측정값(메모리 M·CPU 부하 L)은 ResourceProbe로 주입한다.

export interface ResourceSample {
  /** 가용 메모리(바이트), M */
  availableMemoryBytes: number;
  /** 1분 평균 부하, L */
  loadAvg1: number;
  /** CPU 스레드 수 */
  cpuThreads: number;
}

export interface ResourceProbe {
  sample(): Promise<ResourceSample>;
}

/** /proc/meminfo 텍스트에서 MemAvailable(바이트)을 읽는다. 없으면 null. */
export function parseMemAvailable(meminfo: string): number | null {
  const m = /^MemAvailable:\s+(\d+)\s+kB$/m.exec(meminfo);
  return m ? Number(m[1]) * 1024 : null;
}

export class SystemResourceProbe implements ResourceProbe {
  async sample(): Promise<ResourceSample> {
    let available: number | null = null;
    try {
      available = parseMemAvailable(await readFile('/proc/meminfo', 'utf8'));
    } catch {
      available = null;
    }
    return {
      availableMemoryBytes: available ?? os.freemem(),
      loadAvg1: os.loadavg()[0] ?? 0,
      cpuThreads: os.availableParallelism(),
    };
  }
}

/** 시험용: 값을 직접 지정·변경한다. 실제 메모리를 소모하지 않는다. */
export class FakeResourceProbe implements ResourceProbe {
  constructor(private current: ResourceSample) {}

  set(partial: Partial<ResourceSample>): void {
    this.current = { ...this.current, ...partial };
  }

  sample(): Promise<ResourceSample> {
    return Promise.resolve({ ...this.current });
  }
}
