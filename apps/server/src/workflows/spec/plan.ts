import type { SpecPlanDocument } from '@devserver/shared';

// 06 5절 "계획 검증": 문서 수 1~50, 의존 관계에 순환 없음(경로·중복은 `SpecPlanDataSchema`가 이미 본다).

export const SPEC_PLAN_MAX_DOCS = 50;

export interface PlanProblem {
  path: string;
  message: string;
}

/** 계획의 추가 검증. 스키마가 못 보는 문서 수 상한, 없는 순번 참조, 자기 참조, 순환을 찾는다. */
export function validateSpecPlanGraph(docs: readonly SpecPlanDocument[]): PlanProblem[] {
  const problems: PlanProblem[] = [];
  if (docs.length < 1 || docs.length > SPEC_PLAN_MAX_DOCS) {
    problems.push({
      path: 'data.documents',
      message: `문서 수는 1~${SPEC_PLAN_MAX_DOCS}개여야 함(현재 ${docs.length}개)`,
    });
  }
  const seqs = new Set(docs.map((d) => d.seq));
  docs.forEach((d, i) => {
    for (const dep of d.dependsOn) {
      if (dep === d.seq) {
        problems.push({ path: `data.documents[${i}].dependsOn`, message: '자기 자신에 의존' });
      } else if (!seqs.has(dep)) {
        problems.push({
          path: `data.documents[${i}].dependsOn`,
          message: `없는 순번 ${dep}을(를) 참조`,
        });
      }
    }
  });
  if (problems.length === 0) {
    const cycle = findCycle(docs);
    if (cycle) {
      problems.push({
        path: 'data.documents',
        message: `의존 관계에 순환이 있음: ${cycle.join(' → ')}`,
      });
    }
  }
  return problems;
}

function findCycle(docs: readonly SpecPlanDocument[]): number[] | null {
  const deps = new Map(docs.map((d) => [d.seq, d.dependsOn]));
  const state = new Map<number, 1 | 2>();
  const stack: number[] = [];
  const visit = (n: number): number[] | null => {
    state.set(n, 1);
    stack.push(n);
    for (const m of deps.get(n) ?? []) {
      if (state.get(m) === 1) return [...stack.slice(stack.indexOf(m)), m];
      if (!state.has(m)) {
        const c = visit(m);
        if (c) return c;
      }
    }
    stack.pop();
    state.set(n, 2);
    return null;
  };
  for (const d of docs) {
    if (!state.has(d.seq)) {
      const c = visit(d.seq);
      if (c) return c;
    }
  }
  return null;
}

/** 의존 순서(의존 문서가 먼저)로 정렬한다. 같은 깊이에서는 순번이 작은 것이 먼저. 순환이 없다고 가정한다. */
export function orderSpecPlan<T extends { seq: number; dependsOn: readonly number[] }>(
  docs: readonly T[],
): T[] {
  const left = [...docs].sort((a, b) => a.seq - b.seq);
  const done = new Set<number>();
  const out: T[] = [];
  while (left.length > 0) {
    const i = left.findIndex((d) => d.dependsOn.every((x) => done.has(x)));
    const [pick] = left.splice(i < 0 ? 0 : i, 1) as [T];
    out.push(pick);
    done.add(pick.seq);
  }
  return out;
}
