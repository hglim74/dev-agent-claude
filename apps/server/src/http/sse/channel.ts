import type { FastifyReply, FastifyRequest } from 'fastify';
import { ApiError } from '../errors.js';

// 12 10절 공통: `text/event-stream`, 25초 주석 heartbeat, `retry: 3000`, 세션당 동시 연결 10개,
// 세션이 만료·폐기되면 60초 안에 끊기(SEC-3). 프록시가 버퍼링하지 않도록 헤더를 단다.

export const HEARTBEAT_MS = 25_000;
export const SESSION_CHECK_MS = 15_000;
export const RETRY_MS = 3000;
export const MAX_STREAMS_PER_SESSION = 10;
/** 느린 클라이언트: 쓰기 대기량이 이를 넘으면 끊는다(브라우저가 `Last-Event-ID`로 재연결). */
export const MAX_WRITE_BACKLOG_BYTES = 1024 * 1024;

/** 반복 타이머. 시험에서는 가짜로 바꾼다. */
export interface SseTimers {
  every(ms: number, fn: () => void): () => void;
}

export const systemTimers: SseTimers = {
  every(ms, fn) {
    const t = setInterval(fn, ms);
    t.unref();
    return () => clearInterval(t);
  },
};

/** 세션별 열린 스트림 수(상태 이벤트와 로그 스트림이 같은 한도를 쓴다). */
export class StreamRegistry {
  private readonly counts = new Map<string, number>();

  constructor(private readonly max = MAX_STREAMS_PER_SESSION) {}

  /** 해제 함수를 돌려 준다. 한도를 넘으면 `429 too_many_streams`. */
  acquire(sessionKey: string): () => void {
    const n = this.counts.get(sessionKey) ?? 0;
    if (n >= this.max) {
      throw new ApiError(
        'too_many_streams',
        `동시에 열 수 있는 실시간 연결은 ${this.max}개입니다.`,
      );
    }
    this.counts.set(sessionKey, n + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const c = (this.counts.get(sessionKey) ?? 1) - 1;
      if (c <= 0) this.counts.delete(sessionKey);
      else this.counts.set(sessionKey, c);
    };
  }

  count(sessionKey: string): number {
    return this.counts.get(sessionKey) ?? 0;
  }
}

export interface SseFrame {
  id?: string | number;
  event?: string;
  /** JSON 직렬화된 한 줄(또는 여러 줄 문자열) */
  data: string;
}

export function formatFrame(f: SseFrame): string {
  let out = '';
  if (f.id !== undefined) out += `id: ${f.id}\n`;
  if (f.event) out += `event: ${f.event}\n`;
  for (const line of f.data.split('\n')) out += `data: ${line}\n`;
  return `${out}\n`;
}

export interface ChannelOptions {
  timers: SseTimers;
  release: () => void;
  /** 세션이 아직 유효한지. 없으면 확인하지 않는다. */
  isActive?: () => boolean;
}

export class SseChannel {
  private closed = false;
  private readonly closeHandlers: Array<() => void> = [];
  private readonly stops: Array<() => void> = [];

  private constructor(
    private readonly reply: FastifyReply,
    private readonly o: ChannelOptions,
  ) {}

  /** 응답을 가로채 SSE 헤더를 보내고 `retry:`를 알린다. */
  static open(request: FastifyRequest, reply: FastifyReply, o: ChannelOptions): SseChannel {
    const ch = new SseChannel(reply, o);
    reply.hijack();
    const raw = reply.raw;
    raw.writeHead(200, {
      ...reply.getHeaders(),
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    } as Record<string, string>);
    raw.write(`retry: ${RETRY_MS}\n\n`);
    request.raw.on('close', () => ch.close());
    raw.on('close', () => ch.close());
    raw.on('error', () => ch.close());
    ch.stops.push(o.timers.every(HEARTBEAT_MS, () => ch.comment('ping')));
    if (o.isActive) {
      const isActive = o.isActive;
      ch.stops.push(
        o.timers.every(SESSION_CHECK_MS, () => {
          if (!isActive()) ch.close();
        }),
      );
    }
    return ch;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  onClose(fn: () => void): void {
    if (this.closed) fn();
    else this.closeHandlers.push(fn);
  }

  send(frame: SseFrame): void {
    this.write(formatFrame(frame));
  }

  comment(text: string): void {
    this.write(`: ${text}\n\n`);
  }

  private write(chunk: string): void {
    if (this.closed) return;
    const raw = this.reply.raw;
    try {
      raw.write(chunk);
    } catch {
      this.close();
      return;
    }
    if (raw.writableLength > MAX_WRITE_BACKLOG_BYTES) this.close();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const stop of this.stops) stop();
    this.o.release();
    for (const fn of this.closeHandlers) {
      try {
        fn();
      } catch {
        // 정리 중 예외는 무시한다.
      }
    }
    const raw = this.reply.raw;
    if (!raw.writableEnded) {
      try {
        raw.end();
      } catch {
        // 이미 끊긴 소켓
      }
    }
  }
}
