// 02 6.2절·12 10절: 서버 안의 상태 이벤트 버스. 도메인 코드가 publish하고 SSE(Step 14)·알림이 subscribe한다.
// 이벤트마다 단조 증가 id를 붙이고 최근 N건을 보관해 `Last-Event-ID` 재연결(12 10.2절)에 쓴다.

export interface AppEventInput {
  /** 이벤트 유형(예: `ticket.updated`). 클라이언트는 모르는 유형을 무시한다. */
  type: string;
  projectId?: string | null;
  ticketId?: string | null;
  data?: unknown;
}

export interface AppEvent extends AppEventInput {
  /** 1부터 단조 증가. SSE `id:`로 쓴다. */
  id: number;
  /** 발행 시각(epoch ms) */
  at: number;
}

export type EventListener = (event: AppEvent) => void;

/** 이벤트를 DB `events`에 남기는 저장소(07 3.9절). 없으면 메모리 보관만 한다(시험·골격용). */
export interface EventStorage {
  /** 이벤트를 쓰고 증가 정수 id를 돌려 준다. */
  append(input: {
    type: string;
    projectId: string | null;
    ticketId: string | null;
    data: unknown;
    at: number;
  }): number;
  /** `lastId`보다 큰 이벤트(오름차순) */
  since(lastId: number): AppEvent[];
  /** 가장 작은 보관 id. 비어 있으면 null */
  firstId(): number | null;
  /** 지금까지 발급된 가장 큰 id(비어 있어도 AUTOINCREMENT 값). 없으면 0 */
  lastId(): number;
}

export type ReplayGap = 'expired' | 'unknown_id';

export interface EventBusOptions {
  now: () => number;
  /** 재연결용으로 보관하는 최근 이벤트 수 */
  bufferSize?: number;
  /** 있으면 발행 이벤트를 DB에 쓰고 재전송도 DB에서 읽는다(10.2절, 24시간 보관) */
  store?: EventStorage;
  /** 리스너가 던진 예외. 다른 리스너와 발행자에게는 영향이 없다. */
  onListenerError?: (error: unknown, event: AppEvent) => void;
}

export const DEFAULT_EVENT_BUFFER = 1000;

export class EventBus {
  private seq = 0;
  private readonly listeners = new Set<EventListener>();
  private buffer: AppEvent[] = [];
  private readonly size: number;

  constructor(private readonly o: EventBusOptions) {
    this.size = Math.max(1, o.bufferSize ?? DEFAULT_EVENT_BUFFER);
    if (o.store) this.seq = o.store.lastId();
  }

  publish(input: AppEventInput): AppEvent {
    const at = this.o.now();
    const base = { projectId: null, ticketId: null, data: null, ...input };
    const id = this.o.store
      ? this.o.store.append({
          type: base.type,
          projectId: base.projectId ?? null,
          ticketId: base.ticketId ?? null,
          data: base.data ?? null,
          at,
        })
      : this.seq + 1;
    this.seq = id;
    const event: AppEvent = { ...base, id, at };
    this.buffer.push(event);
    if (this.buffer.length > this.size) this.buffer = this.buffer.slice(-this.size);
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch (error) {
        this.o.onListenerError?.(error, event);
      }
    }
    return event;
  }

  /** 구독을 해제하는 함수를 돌려 준다. */
  subscribe(listener: EventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * `lastId` 뒤의 보관된 이벤트. 보관 범위를 벗어나 일부를 잃었으면 `gap=true`
   * (클라이언트가 전체를 다시 조회해야 한다).
   */
  replaySince(lastId: number): { events: AppEvent[]; gap: boolean; reason?: ReplayGap } {
    if (lastId > this.seq) return { events: [], gap: true, reason: 'unknown_id' };
    const store = this.o.store;
    if (store) {
      // 요청 번호의 다음 이벤트가 이미 지워졌으면(24시간 보관) 재전송 불가
      const first = store.firstId();
      const expired = first !== null ? lastId < first - 1 : lastId < this.seq;
      if (expired) return { events: [], gap: true, reason: 'expired' };
      return { events: store.since(lastId), gap: false };
    }
    const first = this.buffer[0];
    const gap = first !== undefined ? lastId < first.id - 1 : lastId < this.seq;
    return {
      events: this.buffer.filter((e) => e.id > lastId),
      gap,
      ...(gap ? { reason: 'expired' as const } : {}),
    };
  }

  get lastId(): number {
    return this.seq;
  }

  get listenerCount(): number {
    return this.listeners.size;
  }
}
