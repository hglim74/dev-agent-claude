import { readFile } from 'node:fs/promises';
import { statfs } from 'node:fs/promises';
import os from 'node:os';
import { GB, GIB } from './thresholds.js';

// 19 5절: 표본 읽기. 값마다 따로 실패할 수 있으며 실패한 값은 null이다(판정이 연속 횟수를 0으로 돌린다).
// 스왑은 계산에 넣지 않는다(`MemAvailable`만 읽는다).

export interface ResourceReading {
  /** 가용 메모리 M(GiB). 읽기 실패 null */
  memoryGiB: number | null;
  /** 1분 평균 부하 ÷ 논리 CPU 수 L. 읽기 실패 null */
  load: number | null;
  loadAvg1: number | null;
  cpuCount: number;
  /** `dataRoot`와 프로젝트 폴더 파일시스템 중 가장 작은 여유 공간 D(GB). 하나라도 실패하면 null */
  diskFreeGb: number | null;
  /** 어느 값이 읽히지 않았는가(`warn` 로그용) */
  failed: string[];
}

export interface LinuxProbeIo {
  readFile(path: string): Promise<string>;
  statfs(path: string): Promise<{ bavail: number; bsize: number; fsid?: unknown }>;
  cpuCount(): number;
}

const SYSTEM_IO: LinuxProbeIo = {
  readFile: (p) => readFile(p, 'utf8'),
  statfs: (p) => statfs(p),
  cpuCount: () => os.availableParallelism(),
};

/** `/proc/meminfo`의 `MemAvailable`(kB) → GiB. 없거나 숫자가 아니면 null */
export function parseMemAvailableGiB(text: string): number | null {
  const m = /^MemAvailable:\s+(\d+)\s+kB\s*$/m.exec(text);
  if (!m) return null;
  return (Number(m[1]) * 1024) / GIB;
}

/** `/proc/loadavg`의 첫 값(1분 평균). 형식이 다르면 null */
export function parseLoadAvg1(text: string): number | null {
  const m = /^\s*(\d+(?:\.\d+)?)\s/.exec(text);
  if (!m) return null;
  const v = Number(m[1]);
  return Number.isFinite(v) ? v : null;
}

export class LinuxResourceProbe {
  constructor(
    private readonly io: LinuxProbeIo = SYSTEM_IO,
    private readonly meminfoPath = '/proc/meminfo',
    private readonly loadavgPath = '/proc/loadavg',
  ) {}

  /** `diskPaths`: 가장 작은 여유 공간을 고를 경로들(`dataRoot`·프로젝트 폴더) */
  async read(diskPaths: string[]): Promise<ResourceReading> {
    const failed: string[] = [];
    const cpuCount = Math.max(1, this.io.cpuCount());
    let memoryGiB: number | null = null;
    try {
      memoryGiB = parseMemAvailableGiB(await this.io.readFile(this.meminfoPath));
    } catch {
      memoryGiB = null;
    }
    if (memoryGiB === null) failed.push('memory');
    let loadAvg1: number | null = null;
    try {
      loadAvg1 = parseLoadAvg1(await this.io.readFile(this.loadavgPath));
    } catch {
      loadAvg1 = null;
    }
    if (loadAvg1 === null) failed.push('load');
    let diskFreeGb: number | null = null;
    if (diskPaths.length > 0) {
      const frees: number[] = [];
      let ok = true;
      for (const p of diskPaths) {
        try {
          const s = await this.io.statfs(p);
          frees.push((s.bavail * s.bsize) / GB);
        } catch {
          ok = false;
        }
      }
      if (ok && frees.length > 0) diskFreeGb = Math.min(...frees);
    }
    if (diskFreeGb === null) failed.push('disk');
    return {
      memoryGiB,
      loadAvg1,
      load: loadAvg1 === null ? null : loadAvg1 / cpuCount,
      cpuCount,
      diskFreeGb,
      failed,
    };
  }
}
