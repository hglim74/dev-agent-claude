import { createHash } from 'node:crypto';
import { and, eq, isNull } from 'drizzle-orm';
import type { NormalizedPlanItem } from '@devserver/shared';
import type { RepoDeps } from '../db/repos/deps.js';
import {
  addRelation,
  appendTicketEvent,
  createTicket,
  getTicketBranch,
  maxPlanOrder,
  type TicketRow,
} from '../db/repos/index.js';
import { planItems, plans } from '../db/schema/index.js';
import type { TicketCore } from './ticket-core.js';

// 04 3절·08 6.4절: `impl_plan` 결과를 계획 이력(`plans`·`plan_items`)과 하위 티켓으로 옮긴다.
// 하위 티켓은 `open`으로 만들고 작업을 바로 등록한다. 상위가 `implementing`이 되기 전에는 스케줄러의
// 착수 조건(19 3.2절 1번)이 막으므로 별도 "시작" 단계가 필요 없다.

export interface CreatedSubtasks {
  planId: string;
  revision: number;
  subtasks: TicketRow[];
}

/**
 * 계획 항목을 `dependsOn` 위상 정렬(Kahn, 동순위는 `seq` 오름차순)로 늘어놓는다. 이 순서가 `planOrder`가 된다.
 * 순환은 shared 파서가 거부하므로 가정하지 않지만, 혹시 남으면 남은 항목을 `seq` 순으로 뒤에 붙여 멈추지 않게 한다.
 * 목록에 없는 선행 순번은 무시한다.
 */
export function orderPlanItems<T extends { seq: number; dependsOn: readonly number[] }>(
  items: readonly T[],
): T[] {
  const bySeq = new Map(items.map((i) => [i.seq, i] as const));
  const pending = new Map<number, Set<number>>();
  for (const i of items) {
    pending.set(i.seq, new Set(i.dependsOn.filter((d) => d !== i.seq && bySeq.has(d))));
  }
  const out: T[] = [];
  while (pending.size > 0) {
    let next: number | undefined;
    for (const [seq, deps] of pending) {
      if (deps.size === 0 && (next === undefined || seq < next)) next = seq;
    }
    if (next === undefined) next = Math.min(...pending.keys());
    pending.delete(next);
    for (const deps of pending.values()) deps.delete(next);
    out.push(bySeq.get(next) as T);
  }
  return out;
}

/** 계획 이력 1건을 저장하고(이전 계획은 대체됨 표시) 항목마다 하위 티켓과 선행 관계, 첫 작업을 만든다. */
export function createPlanAndSubtasks(
  core: TicketCore,
  r: RepoDeps,
  parent: TicketRow,
  input: { runId: string | null; items: readonly NormalizedPlanItem[] },
): CreatedSubtasks {
  const now = r.clock.now();
  const prev = r.db
    .select()
    .from(plans)
    .where(and(eq(plans.ticketId, parent.id), eq(plans.kind, 'impl')))
    .all();
  const revision = prev.reduce((m, p) => Math.max(m, p.revision), 0) + 1;
  for (const p of prev) {
    if (p.supersededAt === null) {
      r.db.update(plans).set({ supersededAt: now }).where(eq(plans.id, p.id)).run();
    }
  }
  const resultHash = createHash('sha256').update(JSON.stringify(input.items)).digest('hex');
  const plan = r.db
    .insert(plans)
    .values({
      id: r.ids.next(),
      ticketId: parent.id,
      kind: 'impl',
      revision,
      sourceRunId: input.runId,
      resultHash,
      createdAt: now,
    })
    .returning()
    .get();

  const bySeq = new Map<number, TicketRow>();
  const base = maxPlanOrder(r, parent.id);
  // `planOrder`는 선행 관계를 지키는 위상 정렬 순서다(앞 항목의 결과를 쓰는 항목이 뒤에 온다).
  const sorted = orderPlanItems([...input.items].sort((a, b) => a.seq - b.seq));
  sorted.forEach((item, i) => {
    const sub = createTicket(r, {
      projectId: parent.projectId,
      type: 'subtask',
      title: item.title,
      description: item.detail,
      priority: parent.priority,
      origin: 'admin',
      parentId: parent.id,
      planOrder: base + i + 1,
      persona: item.persona,
      changeFiles: item.changeFiles,
      createdBy: null,
    });
    bySeq.set(item.seq, sub);
    r.db
      .insert(planItems)
      .values({
        id: r.ids.next(),
        planId: plan.id,
        seq: item.seq,
        title: item.title,
        detailJson: JSON.stringify({
          detail: item.detail,
          dependsOn: item.dependsOn,
          persona: item.persona,
          changeFiles: item.changeFiles,
        }),
        subtaskId: sub.id,
      })
      .run();
    appendTicketEvent(r, {
      ticketId: sub.id,
      kind: 'transition',
      actor: 'ai',
      event: 'create',
      toValue: 'open/none/-',
    });
  });
  for (const item of sorted) {
    const sub = bySeq.get(item.seq) as TicketRow;
    for (const d of item.dependsOn) {
      const dep = bySeq.get(d);
      if (dep) addRelation(r, sub.id, dep.id, 'depends_on');
    }
  }
  const subtasks = sorted.map((i) => bySeq.get(i.seq) as TicketRow);
  // 09 8절: 되돌리기 티켓은 첫 항목(`planOrder` 1번)에서 revert하고 나머지는 이 항목에 의존한다.
  if (parent.revertOfSha && subtasks.length > 1) {
    const first = subtasks[0] as TicketRow;
    for (const sub of subtasks.slice(1)) addRelation(r, sub.id, first.id, 'depends_on');
  }
  for (const sub of subtasks) core.registerJob(r, sub);
  return { planId: plan.id, revision, subtasks };
}

/** 하위 티켓 구현이 끝난 항목을 계획 이력에서 `done`으로 표시한다. */
export function markPlanItemDone(r: RepoDeps, subtaskId: string, commitSha: string | null): void {
  r.db
    .update(planItems)
    .set({ state: 'done', commitSha })
    .where(and(eq(planItems.subtaskId, subtaskId), isNull(planItems.commitSha)))
    .run();
}

/**
 * 전환 전(호환) 하위 티켓인가: 자기 `ticket_branches` 행이 있고 아직 머지·삭제되지 않았다(19 12절).
 * 새 하위 티켓은 브랜치·worktree 없이 메인 티켓의 브랜치에서 직접 작업한다.
 */
export function isLegacySubtask(r: RepoDeps, ticket: TicketRow): boolean {
  if (ticket.type !== 'subtask') return false;
  const b = getTicketBranch(r, ticket.id);
  return b !== undefined && b.state !== 'merged' && b.state !== 'deleted';
}
