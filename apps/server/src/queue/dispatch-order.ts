import type { JobRow } from '../db/repos/index.js';
import { STARVATION_MS, isMergeKind } from './limits.js';

// 08 3.3절·19 6.3절 정렬 순서:
// 1 queue_rank=0(서버 중단 복구) → 2 merge·merge_sub → 3 자원 일시정지 재개 작업(승격 → 우선순위 → 먼저 멈춘 순)
// → 4 요청 티켓 priority(24시간 넘게 기다린 medium·low는 high) → 5 queued_at → planOrder → id.

export type Priority = 'urgent' | 'high' | 'medium' | 'low';

const PRIORITY_RANK: Record<Priority, number> = { urgent: 0, high: 1, medium: 2, low: 3 };

export interface DispatchCandidate {
  job: JobRow;
  /** 요청 티켓의 priority(하위 티켓은 상위의 값) */
  priority: Priority;
  /** 하위 티켓의 `plan_order`. 없으면 null */
  planOrder: number | null;
}

/** 24시간 넘게 대기한 `medium`·`low`는 `high`로 본다. */
export function effectivePriority(priority: Priority, queuedAt: number, now: number): Priority {
  if ((priority === 'medium' || priority === 'low') && now - queuedAt > STARVATION_MS)
    return 'high';
  return priority;
}

/** 순서 그룹: 0 중단 복구, 1 머지, 2 자원 일시정지 재개, 3 나머지 */
export function orderGroup(job: JobRow): 0 | 1 | 2 | 3 {
  if (job.queueRank === 0) return 0;
  if (isMergeKind(job.kind)) return 1;
  if (job.pausedAt !== null && job.pauseCause !== null) return 2;
  return 3;
}

function cmp<T extends number | string>(a: T, b: T): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function compareCandidates(a: DispatchCandidate, b: DispatchCandidate, now: number): number {
  const ga = orderGroup(a.job);
  const gb = orderGroup(b.job);
  if (ga !== gb) return ga - gb;
  const pa = PRIORITY_RANK[effectivePriority(a.priority, a.job.queuedAt, now)];
  const pb = PRIORITY_RANK[effectivePriority(b.priority, b.job.queuedAt, now)];
  if (ga === 2) {
    // 승격 작업이 먼저, 그다음 우선순위, 먼저 멈춘 순(19 8.1절)
    const prom = cmp(a.job.promotedAt === null ? 1 : 0, b.job.promotedAt === null ? 1 : 0);
    if (prom !== 0) return prom;
    return cmp(pa, pb) || cmp(a.job.pausedAt ?? 0, b.job.pausedAt ?? 0) || cmp(a.job.id, b.job.id);
  }
  return (
    cmp(pa, pb) ||
    cmp(a.job.queuedAt, b.job.queuedAt) ||
    cmp(a.planOrder ?? Number.MAX_SAFE_INTEGER, b.planOrder ?? Number.MAX_SAFE_INTEGER) ||
    cmp(a.job.id, b.job.id)
  );
}

export function sortCandidates(list: DispatchCandidate[], now: number): DispatchCandidate[] {
  return [...list].sort((a, b) => compareCandidates(a, b, now));
}
