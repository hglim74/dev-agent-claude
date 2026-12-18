// 19 3.1·3.2절: 의존성·변경 예상 파일(`changeFiles`) 판정. 순수 함수만 둔다(DB·시계 없음).

export const CHANGE_FILES_MAX = 50;
/** union 머지(09 4.1절)되므로 겹침 판정에서 뺀다 */
const OVERLAP_EXEMPT = new Set(['decisions.md']);

/** `null`은 "알 수 없음": 같은 상위의 모든 하위 티켓과 겹친다고 본다. */
export type ChangeFiles = readonly string[] | null;

/** 저장소 루트 기준 상대 경로 1~50개. 파일 또는 `/`로 끝나는 폴더만, 와일드카드·`..`·절대 경로 금지 */
export function isValidChangePath(p: unknown): p is string {
  if (typeof p !== 'string' || p.length === 0 || p.length > 500) return false;
  if (p.startsWith('/') || p.includes('\\') || /[*?[\]{}\0]/.test(p)) return false;
  if (p === '/' || p.includes('//')) return false;
  return !p.split('/').some((seg) => seg === '..' || seg === '.');
}

/** 저장 값(JSON 문자열·배열·null)을 정규화한다. 형식이 틀리면 `null`(알 수 없음). 계획을 실패시키지 않는다. */
export function parseChangeFiles(raw: unknown): ChangeFiles {
  let v = raw;
  if (typeof v === 'string') {
    try {
      v = JSON.parse(v) as unknown;
    } catch {
      return null;
    }
  }
  if (!Array.isArray(v) || v.length < 1 || v.length > CHANGE_FILES_MAX) return null;
  if (!v.every(isValidChangePath)) return null;
  return [...new Set(v as string[])];
}

function pathsOverlap(a: string, b: string): boolean {
  if (a === b) return true;
  if (a.endsWith('/') && b.startsWith(a)) return true;
  if (b.endsWith('/') && a.startsWith(b)) return true;
  return false;
}

/** 겹치는 첫 경로쌍(없으면 null). 한쪽이 "알 수 없음"이면 `unknown`으로 겹침을 알린다. */
export interface Overlap {
  /** 내 쪽 경로. 알 수 없음이면 null */
  path: string | null;
  unknown: boolean;
}

export function findOverlap(a: ChangeFiles, b: ChangeFiles): Overlap | null {
  if (a === null || b === null) return { path: null, unknown: true };
  for (const x of a) {
    if (OVERLAP_EXEMPT.has(x)) continue;
    for (const y of b) {
      if (OVERLAP_EXEMPT.has(y)) continue;
      if (pathsOverlap(x, y)) return { path: x.length >= y.length ? x : y, unknown: false };
    }
  }
  return null;
}

// ---- 하위 티켓 착수 조건(3.2절) ----

export interface DepTicket {
  id: string;
  key: string;
  status: string;
  waitingFor: string;
  planOrder: number | null;
  requestChanged: boolean;
  stepsSinceConfirm: number;
  changeFiles: ChangeFiles;
}

export type SubtaskBlock =
  | { reason: 'parent_busy'; detail: string }
  | { reason: 'dependency'; detail: string; ticketKey: string }
  | { reason: 'sequence'; detail: string; ticketKey: string }
  | { reason: 'file_overlap'; detail: string; ticketKey: string; path: string | null }
  | { reason: 'step_limit'; detail: string };

export interface SubtaskStartInput {
  ticket: DepTicket;
  parent: DepTicket;
  /** 같은 상위의 다른 하위 티켓(자신 제외) */
  siblings: readonly DepTicket[];
  /** `dependsOn`의 선행 티켓 */
  dependencies: readonly { key: string; status: string }[];
  /** `maxSteps.impl` */
  maxSteps: number;
}

const FINISHED = new Set(['done', 'canceled']);

/** `a`가 `b`보다 계획 순서가 앞서는가. `planOrder`가 null이면 맨 뒤, 같으면 id(ULID, 생성 순)로 가른다. */
function precedes(a: DepTicket, b: DepTicket): boolean {
  const ao = a.planOrder ?? Number.POSITIVE_INFINITY;
  const bo = b.planOrder ?? Number.POSITIVE_INFINITY;
  if (ao !== bo) return ao < bo;
  return a.id < b.id;
}

/**
 * 19 3.2절 1~5번을 순서대로 본다(3·4번은 계획 순서 직렬). 막혔으면 이유, 아니면 null.
 * 이미 착수한 하위 티켓(`open`이 아님)은 2~5번을 다시 보지 않는다(대기 중 재배정).
 */
export function evaluateSubtaskStart(i: SubtaskStartInput): SubtaskBlock | null {
  const { ticket, parent } = i;
  if (parent.status !== 'implementing' || parent.waitingFor !== 'none' || parent.requestChanged) {
    return { reason: 'parent_busy', detail: '상위 티켓 작업 중' };
  }
  const pending = i.dependencies.find((d) => d.status !== 'done');
  if (pending) {
    return {
      reason: 'dependency',
      detail: `선행 ${pending.key} 대기`,
      ticketKey: pending.key,
    };
  }
  if (ticket.status !== 'open') return null;

  // 3·4번: 계획 순서 직렬. `changeFiles` 겹침은 보지 않는다(호환용 필드).
  for (const s of i.siblings) {
    if (FINISHED.has(s.status)) continue;
    if (precedes(s, ticket)) {
      return { reason: 'sequence', ticketKey: s.key, detail: `앞 단계 ${s.key} 대기` };
    }
    if (s.status !== 'open') {
      return { reason: 'sequence', ticketKey: s.key, detail: `${s.key} 진행 중 — 순서 대기` };
    }
  }

  const started = i.siblings.filter((s) => !FINISHED.has(s.status) && s.status !== 'open').length;
  if (parent.stepsSinceConfirm + started >= i.maxSteps) {
    return { reason: 'step_limit', detail: '상위 티켓의 단계 한도 대기' };
  }
  return null;
}

/** `SHOP-3 → SHOP-5 → SHOP-3` */
export function formatCyclePath(keys: readonly string[]): string {
  return keys.join(' → ');
}

/**
 * 간선 목록(`from`이 `to`에 의존)에 `from → to`를 더하면 순환이 생기는가. 생기면 `from`에서 시작해 닫히는 경로를 돌려 준다.
 * 자기 자신 의존은 `[x, x]`다. DB 없이 시험하기 위한 순수 구현이다(저장 경로는 `findDependencyPath`).
 */
export function findCycleOnAdd(
  edges: ReadonlyMap<string, readonly string[]>,
  from: string,
  to: string,
): string[] | null {
  if (from === to) return [from, from];
  const seen = new Set<string>();
  const stack: string[][] = [[to]];
  while (stack.length > 0) {
    const path = stack.pop()!;
    const cur = path[path.length - 1]!;
    if (cur === from) return [from, ...path];
    if (seen.has(cur)) continue;
    seen.add(cur);
    for (const n of edges.get(cur) ?? []) stack.push([...path, n]);
  }
  return null;
}
