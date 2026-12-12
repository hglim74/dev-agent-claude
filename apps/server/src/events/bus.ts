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

export interface EventBusOptions {
  now: () => number;
  /** 재연결용으로 보관하는 최근 이벤트 수 */
  bufferSize?: number;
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
  }

  publish(input: AppEventInput): AppEvent {
    const event: AppEvent = {
      projectId: null,
      ticketId: null,
      data: null,
      ...input,
      id: ++this.seq,
      at: this.o.now(),
    };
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
  replaySince(lastId: number): { events: AppEvent[]; gap: boolean } {
    const first = this.buffer[0];
    const gap = first !== undefined ? lastId < first.id - 1 : lastId < this.seq;
    return { events: this.buffer.filter((e) => e.id > lastId), gap };
  }

  get lastId(): number {
    return this.seq;
  }

  get listenerCount(): number {
    return this.listeners.size;
  }
}
