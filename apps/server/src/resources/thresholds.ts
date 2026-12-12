import { getSetting, type RepoDeps } from '../db/repos/index.js';

// 19 6.1절: 임계값. 전역 설정(`resources.*`, 관리자만 변경)이고 없으면 기준 호스트 기본값이다.

export const GIB = 1024 ** 3;
export const GB = 1e9;

export interface ResourceThresholds {
  memory: { assignGiB: number; pauseGiB: number; emergencyGiB: number; resumeGiB: number };
  load: { assign: number; pause: number; resume: number };
  disk: { assignGb: number; pauseGb: number; resumeGb: number };
}

export const DEFAULT_THRESHOLDS: ResourceThresholds = {
  memory: { assignGiB: 3.0, pauseGiB: 1.5, emergencyGiB: 0.75, resumeGiB: 4.0 },
  load: { assign: 0.75, pause: 1.5, resume: 0.6 },
  disk: { assignGb: 5, pauseGb: 2, resumeGb: 6 },
};

/** 19 5절·6.1절의 연속 횟수와 시간(표본 5초 기준) */
export const SAMPLE_INTERVAL_MS = 5_000;
export const MEMORY_PAUSE_STREAK = 3;
export const LOAD_PAUSE_STREAK = 12;
export const RESUME_STREAK = 12;
/** 새로 시작·재개한 AI run·빌드가 아직 쓰지 않은 메모리 몫(19 5절) */
export const START_RESERVE_GIB = 1.5;
export const START_RESERVE_WINDOW_MS = 60_000;
/** 일시정지는 한 번에 1개, 멈춘 뒤 30초 지켜본다(19 7.1절). 재개도 30초에 1개(8.1절) */
export const PAUSE_OBSERVE_MS = 30_000;
export const RESUME_INTERVAL_MS = 30_000;
/** 승격·보호·알림(19 8.2절) */
export const PROMOTE_AFTER_MS = 30 * 60_000;
export const PROMOTE_AFTER_PAUSES = 3;
export const PROTECT_MS = 5 * 60_000;
export const PROTECT_PROMOTED_MS = 15 * 60_000;
export const WAIT_ALERT_MS = 60 * 60_000;

function pick(repo: RepoDeps, key: string, dflt: number): number {
  const v = getSetting(repo, { scope: 'global' }, key);
  return typeof v === 'number' && Number.isFinite(v) ? v : dflt;
}

/** 전역 설정에서 읽는다. 값이 없으면 기본값. */
export function readThresholds(repo: RepoDeps): ResourceThresholds {
  const d = DEFAULT_THRESHOLDS;
  return {
    memory: {
      assignGiB: pick(repo, 'resources.memory.assignGiB', d.memory.assignGiB),
      pauseGiB: pick(repo, 'resources.memory.pauseGiB', d.memory.pauseGiB),
      emergencyGiB: pick(repo, 'resources.memory.emergencyGiB', d.memory.emergencyGiB),
      resumeGiB: pick(repo, 'resources.memory.resumeGiB', d.memory.resumeGiB),
    },
    load: {
      assign: pick(repo, 'resources.load.assign', d.load.assign),
      pause: pick(repo, 'resources.load.pause', d.load.pause),
      resume: pick(repo, 'resources.load.resume', d.load.resume),
    },
    disk: {
      assignGb: pick(repo, 'resources.disk.assignGb', d.disk.assignGb),
      pauseGb: pick(repo, 'resources.disk.pauseGb', d.disk.pauseGb),
      resumeGb: pick(repo, 'resources.disk.resumeGb', d.disk.resumeGb),
    },
  };
}
