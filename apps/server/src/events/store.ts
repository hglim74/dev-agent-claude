import { asc, gt, min, sql } from 'drizzle-orm';
import { events } from '../db/schema/index.js';
import type { RepoDeps } from '../db/repos/deps.js';
import type { AppEvent, EventStorage } from './bus.js';

// 07 3.9절 `events`: SSE 재전송 버퍼. 24시간이 지난 행은 일일 정리(`purgeExpired`)가 지운다.

/** 재연결 한 번에 읽는 최대 건수(그보다 많이 밀렸으면 다음 호출이 이어서 읽는다) */
const REPLAY_LIMIT = 5000;

export class DbEventStore implements EventStorage {
  constructor(private readonly deps: Pick<RepoDeps, 'db'>) {}

  append(input: {
    type: string;
    projectId: string | null;
    ticketId: string | null;
    data: unknown;
    at: number;
  }): number {
    const row = this.deps.db
      .insert(events)
      .values({
        type: input.type,
        projectId: input.projectId,
        ticketId: input.ticketId,
        payloadJson: JSON.stringify(input.data ?? null),
        createdAt: input.at,
      })
      .returning({ id: events.id })
      .get();
    return row.id;
  }

  since(lastId: number): AppEvent[] {
    return this.deps.db
      .select()
      .from(events)
      .where(gt(events.id, lastId))
      .orderBy(asc(events.id))
      .limit(REPLAY_LIMIT)
      .all()
      .map((r) => ({
        id: r.id,
        type: r.type,
        projectId: r.projectId,
        ticketId: r.ticketId,
        data: JSON.parse(r.payloadJson) as unknown,
        at: r.createdAt,
      }));
  }

  firstId(): number | null {
    const r = this.deps.db
      .select({ v: min(events.id) })
      .from(events)
      .get();
    return r?.v ?? null;
  }

  lastId(): number {
    const seq = this.deps.db.all<{ seq: number }>(
      sql`SELECT seq FROM sqlite_sequence WHERE name = 'events'`,
    );
    return seq[0]?.seq ?? 0;
  }
}
