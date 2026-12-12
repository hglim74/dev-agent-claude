import type { PauseCause } from './judge.js';

// 19 7.1절·8.3절: 일시정지 대상 선정(순수 함수). 정지 금지 작업과 최소 1개 진행 보장을 적용하고
// 남은 후보를 정해진 순서로 정렬한다.

export type Priority = 'urgent' | 'high' | 'medium' | 'low';

export type PauseStage = 'claude' | 'verify' | 'command';

export interface PauseCandidate {
  jobId: string;
  kind: string;
  /** `jobs.resource` */
  resource: 'ai' | 'build' | 'other';
  /** 릴리즈 티켓의 `build`·`test`(정지 금지) */
  releaseTicket: boolean;
  /** 지금 어느 단계인가(재개 지점) */
  stage: PauseStage;
  priority: Priority;
  startedAt: number;
  /** 승격됐다(8.2절). 다음 일시정지 선정에서 마지막 순위 */
  promoted: boolean;
  /** 재개 직후 보호 시간이 끝나는 시각(없으면 null) */
  protectedUntilAt: number | null;
}

/** 이 작업들은 안에서 실행하는 시험·빌드 명령도 끊지 않는다(19 7.1절). */
export const PAUSE_FORBIDDEN_KINDS: readonly string[] = [
  'merge',
  'merge_sub',
  'version',
  'deploy',
  'claude_init',
  'import_claude_md',
];

const PRIORITY_RANK: Record<Priority, number> = { low: 0, medium: 1, high: 2, urgent: 3 };

export function isPausable(c: PauseCandidate): boolean {
  if (PAUSE_FORBIDDEN_KINDS.includes(c.kind)) return false;
  if (c.releaseTicket && (c.kind === 'build' || c.kind === 'test')) return false;
  return true;
}

function cmpNum(a: number, b: number): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** 7.1절 정렬: 앞쪽이 먼저 멈춘다. */
export function comparePauseOrder(a: PauseCandidate, b: PauseCandidate): number {
  const aiFirst = cmpNum(a.resource === 'ai' ? 0 : 1, b.resource === 'ai' ? 0 : 1);
  if (aiFirst) return aiFirst;
  const promoted = cmpNum(a.promoted ? 1 : 0, b.promoted ? 1 : 0);
  if (promoted) return promoted;
  const stage = cmpNum(a.stage === 'verify' ? 1 : 0, b.stage === 'verify' ? 1 : 0);
  if (stage) return stage;
  const prio = cmpNum(PRIORITY_RANK[a.priority], PRIORITY_RANK[b.priority]);
  if (prio) return prio;
  const started = cmpNum(b.startedAt, a.startedAt); // 늦게 시작한 것 먼저
  if (started) return started;
  return a.jobId < b.jobId ? -1 : a.jobId > b.jobId ? 1 : 0;
}

export interface SelectOptions {
  cause: PauseCause;
  now: number;
  /** 지금 실행 중인 `ai`·`build` 작업 수(최소 1개 진행 보장의 분모) */
  runningAiBuild: number;
}

/**
 * 이번에 멈출 작업들. 디스크·비상(`memory_emergency`) 정지는 최소 1개 보장과 재개 보호를 적용하지 않지만
 * 비상은 표본마다 1개, 디스크는 후보 전부를 멈춘다. 그 외(메모리·부하)는 1개만 돌려준다.
 */
export function selectPauseTargets(
  running: readonly PauseCandidate[],
  o: SelectOptions,
): PauseCandidate[] {
  const hard = o.cause === 'disk' || o.cause === 'memory_emergency';
  let pool = running.filter(isPausable);
  if (!hard) {
    pool = pool.filter((c) => c.protectedUntilAt === null || c.protectedUntilAt <= o.now);
  }
  pool.sort(comparePauseOrder);
  if (o.cause === 'disk') return pool;
  if (o.cause === 'memory_emergency') return pool.slice(0, 1);

  // 8.3절 정지 쪽: 실행 중 AI 작업이 1개뿐이면 메모리·부하 사유로 멈추지 않는다.
  const aiRunning = running.filter((c) => c.resource === 'ai').length;
  if (aiRunning <= 1) pool = pool.filter((c) => c.resource !== 'ai');
  // 최소 1개 진행: ai·build 전부가 후보면 가장 마지막 순위 1개는 남긴다.
  if (pool.length >= o.runningAiBuild && pool.length > 0) pool = pool.slice(0, -1);
  return pool.slice(0, 1);
}
