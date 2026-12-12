import type { ResourceReading } from './probe-linux.js';
import {
  LOAD_PAUSE_STREAK,
  MEMORY_PAUSE_STREAK,
  RESUME_STREAK,
  START_RESERVE_GIB,
  type ResourceThresholds,
} from './thresholds.js';

// 19 5~6절: 자원 판정. 표본을 하나씩 넣으면 연속 횟수를 세어 배정·일시정지·재개 가능 여부를 돌려준다.
// 읽기에 실패한 표본(값 하나라도 null)은 모든 연속 횟수를 0으로 돌린다. 배정·재개는 모르는 값을 "만족"으로 보지 않는다.

export type PauseCause = 'memory' | 'memory_emergency' | 'load' | 'disk';

export interface PauseVerdict {
  cause: PauseCause;
  /** 관측값(메모리 GiB·부하 비율·디스크 GB) */
  value: number;
  /** 넘지 말아야 할 기준 */
  threshold: number;
}

export interface JudgeInput {
  reading: ResourceReading;
  /** 최근 60초 안에 시작·재개한 AI run과 빌드 명령 수(유효 가용 메모리 계산, 19 5절) */
  recentStarts: number;
  /** 직전 `disk_blocked` 값(이력 판정) */
  diskBlocked: boolean;
}

export interface Judgment {
  /** 유효 가용 메모리 E(GiB). 읽기 실패 null */
  effectiveGiB: number | null;
  /** 6.1절 "새 배정 허용"(세 조건 모두) */
  assignOk: boolean;
  assignMemoryOk: boolean;
  assignLoadOk: boolean;
  assignDiskOk: boolean;
  /** 6.1절 "재개"(세 조건 모두, 연속 횟수 포함) */
  resumeOk: boolean;
  /** 일시정지 조건(하나만 해당해도). 우선순위 디스크 > 비상 > 메모리 > 부하. 없으면 null */
  pause: PauseVerdict | null;
  /** 이번 표본 뒤 `server_state.disk_blocked` 값(5GB 미만 켬, 6GB 이상 끔, 사이는 유지) */
  diskBlocked: boolean;
  /** 8.3절 시작 보장 조건의 `M ≥ 1.5GiB`(pauseGiB) */
  memoryAboveFloor: boolean;
  /** 표본에 읽지 못한 값이 있었는가 */
  incomplete: boolean;
}

export class ResourceJudge {
  private memPause = 0;
  private loadPause = 0;
  private memResume = 0;
  private loadResume = 0;

  constructor(private readonly thresholds: () => ResourceThresholds) {}

  /** 시험·화면용: 현재 연속 횟수 */
  streaks(): { memPause: number; loadPause: number; memResume: number; loadResume: number } {
    return {
      memPause: this.memPause,
      loadPause: this.loadPause,
      memResume: this.memResume,
      loadResume: this.loadResume,
    };
  }

  private resetStreaks(): void {
    this.memPause = this.loadPause = this.memResume = this.loadResume = 0;
  }

  ingest(input: JudgeInput): Judgment {
    const t = this.thresholds();
    const { memoryGiB: M, load: L, diskFreeGb: D } = input.reading;
    const incomplete = M === null || L === null || D === null;
    // 읽은 값이 하나라도 빠지면 이번 표본은 연속 횟수를 0으로 돌린다(어느 값이 실패했는지와 무관).
    if (incomplete) this.resetStreaks();

    const E = M === null ? null : M - START_RESERVE_GIB * Math.max(0, input.recentStarts);

    if (!incomplete) {
      this.memPause = M < t.memory.pauseGiB ? this.memPause + 1 : 0;
      this.loadPause = L > t.load.pause ? this.loadPause + 1 : 0;
      this.memResume = E !== null && E >= t.memory.resumeGiB ? this.memResume + 1 : 0;
      this.loadResume = L < t.load.resume ? this.loadResume + 1 : 0;
    }

    let diskBlocked = input.diskBlocked;
    if (D !== null) {
      if (D < t.disk.assignGb) diskBlocked = true;
      else if (D >= t.disk.resumeGb) diskBlocked = false;
    }

    const assignMemoryOk = E !== null && E >= t.memory.assignGiB;
    const assignLoadOk = L !== null && L < t.load.assign;
    const assignDiskOk = D !== null && D >= t.disk.assignGb;

    const resumeOk =
      !incomplete &&
      this.memResume >= RESUME_STREAK &&
      this.loadResume >= RESUME_STREAK &&
      D >= t.disk.resumeGb;

    let pause: PauseVerdict | null = null;
    if (D !== null && D < t.disk.pauseGb) {
      pause = { cause: 'disk', value: D, threshold: t.disk.pauseGb };
    } else if (M !== null && M < t.memory.emergencyGiB) {
      pause = { cause: 'memory_emergency', value: M, threshold: t.memory.emergencyGiB };
    } else if (!incomplete && this.memPause >= MEMORY_PAUSE_STREAK) {
      pause = { cause: 'memory', value: M, threshold: t.memory.pauseGiB };
    } else if (!incomplete && this.loadPause >= LOAD_PAUSE_STREAK) {
      pause = { cause: 'load', value: L, threshold: t.load.pause };
    }

    return {
      effectiveGiB: E,
      assignOk: assignMemoryOk && assignLoadOk && assignDiskOk,
      assignMemoryOk,
      assignLoadOk,
      assignDiskOk,
      resumeOk,
      pause,
      diskBlocked,
      memoryAboveFloor: M !== null && M >= t.memory.pauseGiB,
      incomplete,
    };
  }
}
