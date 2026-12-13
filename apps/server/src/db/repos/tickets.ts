import { and, desc, eq, sql } from 'drizzle-orm';
import type {
  Grade,
  Importance,
  Origin,
  Persona,
  Priority,
  Severity,
  TicketStatus,
  TicketType,
} from '@devserver/shared';
import { projects, ticketEvents, tickets } from '../schema/index.js';
import type { RepoDeps } from './deps.js';

export type TicketRow = typeof tickets.$inferSelect;

export interface CreateTicketInput {
  projectId: string;
  type: TicketType;
  title: string;
  description?: string;
  priority?: Priority;
  origin: Origin;
  parentId?: string | null;
  planOrder?: number | null;
  persona?: Persona | null;
  changeFiles?: string[] | null;
  createdBy?: string | null;
  /** 자가 장애 티켓(`issue`·`system`)의 필수 값(07 3.3절 CHECK). 서버 코드만 채운다. */
  incident?: {
    fingerprint: string;
    severity: Severity;
    importance: Importance;
    grade: Grade;
    fixGeneration?: number;
    autoApplyBlocked?: boolean;
  };
}

/**
 * 티켓 번호를 projects.next_ticket_no에서 할당해 한 트랜잭션으로 만든다.
 * 키는 `<접두어>-<번호>`(07 3.3절).
 */
export function createTicket(deps: RepoDeps, input: CreateTicketInput): TicketRow {
  return deps.db.transaction((tx) => {
    const project = tx.select().from(projects).where(eq(projects.id, input.projectId)).get();
    if (!project) throw new Error(`프로젝트를 찾을 수 없습니다: ${input.projectId}`);
    const number = project.nextTicketNo;
    tx.update(projects)
      .set({ nextTicketNo: number + 1 })
      .where(eq(projects.id, project.id))
      .run();
    const now = deps.clock.now();
    return tx
      .insert(tickets)
      .values({
        id: deps.ids.next(),
        projectId: project.id,
        number,
        key: `${project.ticketPrefix}-${number}`,
        type: input.type,
        title: input.title,
        description: input.description ?? '',
        priority: input.priority ?? 'medium',
        origin: input.origin,
        parentId: input.parentId ?? null,
        planOrder: input.planOrder ?? null,
        persona: input.persona ?? null,
        changeFilesJson: input.changeFiles ? JSON.stringify(input.changeFiles) : null,
        createdBy: input.createdBy ?? null,
        ...(input.incident
          ? {
              fingerprint: input.incident.fingerprint,
              severity: input.incident.severity,
              importance: input.incident.importance,
              grade: input.incident.grade,
              serverGrade: input.incident.grade,
              fixGeneration: input.incident.fixGeneration ?? 0,
              autoApplyBlocked: input.incident.autoApplyBlocked ? 1 : 0,
            }
          : {}),
        createdAt: now,
        updatedAt: now,
      })
      .returning()
      .get();
  });
}

export function getTicket(deps: RepoDeps, id: string): TicketRow | undefined {
  return deps.db.select().from(tickets).where(eq(tickets.id, id)).get();
}

export function findTicketByKey(
  deps: RepoDeps,
  projectId: string,
  key: string,
): TicketRow | undefined {
  return deps.db
    .select()
    .from(tickets)
    .where(and(eq(tickets.projectId, projectId), eq(tickets.key, key)))
    .get();
}

export function listTickets(
  deps: RepoDeps,
  projectId: string,
  opts: { status?: TicketStatus; limit?: number } = {},
): TicketRow[] {
  const where = opts.status
    ? and(eq(tickets.projectId, projectId), eq(tickets.status, opts.status))
    : eq(tickets.projectId, projectId);
  return deps.db
    .select()
    .from(tickets)
    .where(where)
    .orderBy(desc(tickets.updatedAt), desc(tickets.id))
    .limit(opts.limit ?? 100)
    .all();
}

export function listSubtasks(deps: RepoDeps, parentId: string): TicketRow[] {
  return deps.db
    .select()
    .from(tickets)
    .where(eq(tickets.parentId, parentId))
    .orderBy(tickets.planOrder)
    .all();
}

export interface TicketEventInput {
  ticketId: string;
  kind: (typeof ticketEvents.$inferInsert)['kind'];
  actor: (typeof ticketEvents.$inferInsert)['actor'];
  event: string;
  fromValue?: string | null;
  toValue?: string | null;
  userId?: string | null;
  runId?: string | null;
}

/** 이력은 추가만 한다. */
export function appendTicketEvent(deps: RepoDeps, input: TicketEventInput): void {
  deps.db
    .insert(ticketEvents)
    .values({
      id: deps.ids.next(),
      ticketId: input.ticketId,
      kind: input.kind,
      actor: input.actor,
      event: input.event,
      fromValue: input.fromValue ?? null,
      toValue: input.toValue ?? null,
      userId: input.userId ?? null,
      runId: input.runId ?? null,
      createdAt: deps.clock.now(),
    })
    .run();
}

export function listTicketEvents(deps: RepoDeps, ticketId: string) {
  return deps.db
    .select()
    .from(ticketEvents)
    .where(eq(ticketEvents.ticketId, ticketId))
    .orderBy(ticketEvents.createdAt, ticketEvents.id)
    .all();
}

export function countTickets(deps: RepoDeps, projectId: string): number {
  const row = deps.db
    .select({ n: sql<number>`count(*)` })
    .from(tickets)
    .where(eq(tickets.projectId, projectId))
    .get();
  return row?.n ?? 0;
}

/** 프로젝트와 무관하게 티켓키(대소문자 무시)로 찾는다. 접두어는 반환·삭제되지 않은 프로젝트 사이에서 유일하다. */
export function findTicketByKeyAnywhere(deps: RepoDeps, key: string): TicketRow | undefined {
  const row = deps.db
    .select({ t: tickets })
    .from(tickets)
    .innerJoin(projects, eq(projects.id, tickets.projectId))
    .where(
      and(
        eq(tickets.key, key.toUpperCase()),
        eq(projects.slugReleased, 0),
        sql`${projects.status} <> 'deleted'`,
      ),
    )
    .get();
  return row?.t;
}
