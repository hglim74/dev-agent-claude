import { useEffect, useRef, useState } from 'react';
import type { ApiClient } from '../api/client';
import type { EventSourceFactory, EventSourceLike } from '../api/sse';
import { appendEntry, emptyBuffer, parseEntryPayload } from './run-log-model';
import type { LogBuffer } from './run-log-model';

// 13 5.8·9절: 로그 스트림. 서버의 `id`는 로그 파일의 바이트 위치이므로, 연결이 끊겼다 다시 열릴 때
// 마지막 `id`를 `lastEventId`로 보내 이어 받는다(브라우저 자동 재연결은 `Last-Event-ID` 헤더로 같은 일을 한다).

export type StreamState = 'connecting' | 'live' | 'reconnecting' | 'ended' | 'expired' | 'too_many';

export interface StreamEnd {
  status: string;
  exitCode: number | null;
}

export interface LogStream {
  buffer: LogBuffer;
  state: StreamState;
  end: StreamEnd | null;
}

export const RETRY_MS = 3000;

export function useLogStream(o: {
  client: ApiClient;
  kind: 'run' | 'command';
  id: string;
  createEventSource?: EventSourceFactory | undefined;
}): LogStream {
  const { client, kind, id, createEventSource } = o;
  const [buffer, setBuffer] = useState<LogBuffer>(emptyBuffer);
  const [state, setState] = useState<StreamState>('connecting');
  const [end, setEnd] = useState<StreamEnd | null>(null);
  const bufRef = useRef<LogBuffer>(buffer);

  useEffect(() => {
    bufRef.current = emptyBuffer();
    setBuffer(bufRef.current);
    setState('connecting');
    setEnd(null);

    const path = `/${kind === 'run' ? 'runs' : 'command-runs'}/${encodeURIComponent(id)}/stream`;
    const make: EventSourceFactory =
      createEventSource ?? ((url) => new EventSource(url) as unknown as EventSourceLike);
    let stopped = false;
    let finished = false;
    let lastId: string | null = null;
    let es: EventSourceLike | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const open = (): void => {
      if (stopped || finished) return;
      const source = make(client.url(path, lastId ? { lastEventId: lastId } : undefined));
      es = source;
      source.onopen = () => setState('live');
      source.addEventListener('log.entry', (ev) => {
        if (ev.lastEventId) lastId = ev.lastEventId;
        const entry = parseEntryPayload(ev.data);
        if (!entry) return;
        bufRef.current = appendEntry(bufRef.current, entry);
        setBuffer(bufRef.current);
      });
      source.addEventListener('log.end', (ev) => {
        if (ev.lastEventId) lastId = ev.lastEventId;
        finished = true;
        try {
          const v = JSON.parse(ev.data ?? '{}') as Partial<StreamEnd>;
          setEnd({ status: v.status ?? 'succeeded', exitCode: v.exitCode ?? null });
        } catch {
          setEnd({ status: 'succeeded', exitCode: null });
        }
        setState('ended');
        source.close();
      });
      source.onerror = () => {
        if (stopped || finished) return;
        setState('reconnecting');
        // 브라우저가 스스로 다시 연결 중이면 기다린다. 닫혔으면 원인을 확인하고 직접 다시 연다.
        if (source.readyState !== 2) return;
        source.close();
        void diagnose();
      };
    };

    const diagnose = async (): Promise<void> => {
      const status = await client.probeStatus(path, lastId ? { lastEventId: lastId } : undefined);
      if (stopped || finished) return;
      if (status === 410) return setState('expired');
      if (status === 429) return setState('too_many');
      timer = setTimeout(open, RETRY_MS);
    };

    open();
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      es?.close();
    };
  }, [client, kind, id, createEventSource]);

  return { buffer, state, end };
}
