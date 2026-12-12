import type { QueryValue } from '../api/client';

// 04 8절·13 5.5절: 필터·검색·정렬은 질의 문자열에 담고(칸반·리스트 공유), 마지막 보기는 기기에 둔다.

export const VIEW_KEY = 'devserver.ticketView';
export type TicketView = 'list' | 'board';

/** 값이 여러 개일 수 있는 필터 키(항목 간 AND, 같은 키 안에서는 OR). */
export const MULTI_KEYS = [
  'type',
  'status',
  'priority',
  'waitingFor',
  'persona',
  'origin',
  'grade',
  'applyState',
  'label',
] as const;
export type MultiKey = (typeof MULTI_KEYS)[number];

const FLAG_KEYS = ['includeSubtasks', 'includeSetup'] as const;

export function readView(): TicketView {
  try {
    return globalThis.localStorage?.getItem(VIEW_KEY) === 'board' ? 'board' : 'list';
  } catch {
    return 'list';
  }
}

export function storeView(v: TicketView): void {
  try {
    globalThis.localStorage?.setItem(VIEW_KEY, v);
  } catch {
    /* 저장 불가 환경은 기억하지 않는다 */
  }
}

/** 필터로 세는 항목 수(검색·정렬·빠른 필터·플래그는 제외). */
export function activeFilterCount(p: URLSearchParams): number {
  return MULTI_KEYS.reduce((n, k) => n + p.getAll(k).length, 0) + (p.get('projectId') ? 1 : 0);
}

export function hasAnyCondition(p: URLSearchParams): boolean {
  return (
    activeFilterCount(p) > 0 ||
    p.has('q') ||
    p.has('quick') ||
    FLAG_KEYS.some((k) => p.get(k) === 'true')
  );
}

/** 칸반·리스트 API로 보낼 질의. `커서`는 호출자가 붙인다. */
export function toApiQuery(
  p: URLSearchParams,
  scope: { projectId: string | null },
): Record<string, QueryValue> {
  const out: Record<string, QueryValue> = {};
  for (const k of MULTI_KEYS) {
    const v = p.getAll(k);
    if (v.length > 0) out[k] = v;
  }
  const projects = p.getAll('projectId');
  if (scope.projectId) out.projectId = scope.projectId;
  else if (projects.length > 0) out.projectId = projects;
  for (const k of [
    'quick',
    'q',
    'sort',
    'order',
    'createdFrom',
    'createdTo',
    'updatedFrom',
    'updatedTo',
  ]) {
    const v = p.get(k);
    if (v) out[k] = v;
  }
  for (const k of FLAG_KEYS) if (p.get(k) === 'true') out[k] = 'true';
  return out;
}

/** 안정된 캐시 키용 문자열 */
export function queryKeyOf(q: Record<string, QueryValue>): string {
  return JSON.stringify(Object.entries(q).sort(([a], [b]) => a.localeCompare(b)));
}

export function toggleMulti(p: URLSearchParams, key: string, value: string): URLSearchParams {
  const next = new URLSearchParams(p);
  const cur = next.getAll(key);
  next.delete(key);
  const set = cur.includes(value) ? cur.filter((x) => x !== value) : [...cur, value];
  for (const v of set) next.append(key, v);
  return next;
}

export function setSingle(p: URLSearchParams, key: string, value: string | null): URLSearchParams {
  const next = new URLSearchParams(p);
  if (value === null || value === '') next.delete(key);
  else next.set(key, value);
  return next;
}

/** 필터·검색·빠른 필터를 모두 지우고 정렬만 남긴다. */
export function resetFilters(p: URLSearchParams): URLSearchParams {
  const next = new URLSearchParams();
  const sort = p.get('sort');
  const order = p.get('order');
  if (sort) next.set('sort', sort);
  if (order) next.set('order', order);
  return next;
}
