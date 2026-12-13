import type { Release, ReleaseRollout, RolloutAction } from '../api/types';

// 13 5.15절·10 8.5절: 릴리즈 화면의 순수 판정. 비율은 화면에서 %, API에서 0 초과 1 이하의 소수다.

export const NOTE_MAX = 500;
export const RECOMMENDED_PERCENTS = [10, 25, 50, 100] as const;
const VERSION_RE = /^\d+\.\d+\.\d+$/;

export const toFraction = (percent: number): number => Math.round(percent * 100) / 10000;
export const toPercent = (fraction: number | null): number | null =>
  fraction === null ? null : Math.round(fraction * 10000) / 100;
export const pctText = (fraction: number | null): string =>
  fraction === null ? '' : `${toPercent(fraction)}%`;

export interface CreateDraft {
  versionName: string;
  versionCode: string;
  track: string;
  percent: string;
  notes: Record<string, string>;
  needVersionCode: boolean;
  target: 'none' | 'google_play';
  buildChanged: boolean;
  buildConfirmed: boolean;
}

export type CreateErrors = Partial<
  Record<'versionName' | 'versionCode' | 'percent' | 'notes' | 'build', string>
>;

/** 생성 폼 검증(10 3절): 서버가 다시 검사하지만 화면에서 먼저 막는다. */
export function validateCreate(
  d: CreateDraft,
  m: {
    invalidName: string;
    needNote: string;
    badPercent: string;
    noteLimit: string;
    buildConfirm: string;
  },
): CreateErrors {
  const e: CreateErrors = {};
  if (!VERSION_RE.test(d.versionName.trim())) e.versionName = m.invalidName;
  if (d.needVersionCode && !/^\d+$/.test(d.versionCode.trim())) e.versionCode = '숫자여야 합니다.';
  if (d.target === 'google_play') {
    if (d.track === 'production') {
      const n = Number(d.percent);
      if (!(d.percent.trim() !== '' && n > 0 && n <= 100)) e.percent = m.badPercent;
    }
    const ko = (d.notes['ko-KR'] ?? '').trim();
    if (!ko) e.notes = m.needNote;
    else if (Object.values(d.notes).some((t) => t.length < 1 || t.length > NOTE_MAX))
      e.notes = m.noteLimit;
    if (d.buildChanged && !d.buildConfirmed) e.build = m.buildConfirm;
  }
  return e;
}

/** 7단계 진행 표시(버전·빌드·시험·승인·머지·배포·완료)에서 현재 위치(0~6, 완료는 7) */
export function stageIndex(status: string): number {
  switch (status) {
    case 'open':
    case 'versioning':
      return 0;
    case 'building':
      return 1;
    case 'testing':
      return 2;
    case 'release_approval':
      return 3;
    case 'merging':
      return 4;
    case 'deploying':
    case 'manual_step':
      return 5;
    case 'done':
      return 7;
    default:
      return 0;
  }
}

export function openSteps(r: Pick<Release, 'manualSteps'>): Release['manualSteps'] {
  return r.manualSteps.filter((s) => s.completedAt === null);
}

/** "완료 알림"은 열린 항목 전체를 체크해야 활성화한다(13 5.15절). */
export function canCompleteManual(
  r: Pick<Release, 'manualSteps'>,
  checked: ReadonlySet<string>,
): boolean {
  const open = openSteps(r);
  return open.length > 0 && open.every((s) => checked.has(s.id));
}

/** 출시 관리를 보여 줄 조건: 완료한 production 릴리즈가 Play에 반영되었을 때 */
export function showRollout(
  status: string,
  r: Pick<Release, 'track' | 'deployState' | 'deployTarget'>,
): boolean {
  return (
    status === 'done' &&
    r.deployTarget === 'google_play' &&
    r.deployState === 'verified' &&
    r.track === 'production'
  );
}

/** 승격은 완료한 Play 릴리즈에서(트랙 무관, 더 높은 트랙이 있을 때) */
export function canPromote(
  status: string,
  r: Pick<Release, 'track' | 'deployState' | 'deployTarget'>,
): boolean {
  return (
    status === 'done' &&
    r.deployTarget === 'google_play' &&
    r.deployState === 'verified' &&
    r.track !== null &&
    r.track !== 'production'
  );
}

const TRACKS = ['internal', 'alpha', 'beta', 'production'] as const;
export const higherTracks = (from: string): string[] =>
  TRACKS.slice(TRACKS.indexOf(from as (typeof TRACKS)[number]) + 1);

/** 현재 비율보다 큰 권장 단계(100%는 "전체 출시" 버튼이라 제외) */
export function nextPercents(cur: number | null): number[] {
  const c = toPercent(cur) ?? 0;
  return RECOMMENDED_PERCENTS.filter((p) => p < 100 && p > c);
}

export interface RolloutButtons {
  increase: boolean;
  halt: boolean;
  resume: boolean;
  complete: boolean;
}

/** 8.5절 표: 조회 실패(`null`)면 모든 버튼을 끈다. */
export function rolloutButtons(
  cur: Pick<ReleaseRollout, 'status' | 'userFraction'> | null,
): RolloutButtons {
  if (!cur) return { increase: false, halt: false, resume: false, complete: false };
  return {
    increase: cur.status === 'inProgress' && nextPercents(cur.userFraction).length > 0,
    halt: cur.status === 'inProgress',
    resume: cur.status === 'halted',
    complete: cur.status === 'inProgress' || cur.status === 'halted',
  };
}

/** "출시 중단" 외에는 재인증이 필요하다(12 9.3절). */
export const needsReauth = (a: RolloutAction): boolean => a !== 'halt';
