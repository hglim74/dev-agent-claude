import { createContext, useContext, useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { connectEvents } from '../api/sse';
import type { ConnectionState, EventSourceFactory } from '../api/sse';
import { useSession } from '../auth/session';

// 앱 전체 SSE 연결 1개(13 9절). 인증된 동안에만 연다.

interface Ctx {
  connection: ConnectionState;
}
const C = createContext<Ctx>({ connection: 'connecting' });
const ES = createContext<EventSourceFactory | undefined>(undefined);

/** 로그 스트림 같은 보조 연결이 쓰는 EventSource 생성기(시험에서 교체). */
export function useEventSourceFactory(): EventSourceFactory | undefined {
  return useContext(ES);
}

export function useConnection(): Ctx {
  return useContext(C);
}

export function ConnectionProvider(props: {
  children: ReactNode;
  createEventSource?: EventSourceFactory;
}): ReactNode {
  const { client, state, expire } = useSession();
  const qc = useQueryClient();
  const [connection, setConnection] = useState<ConnectionState>('connecting');
  const authed = state.status === 'authenticated';

  useEffect(() => {
    if (!authed) return undefined;
    setConnection('connecting');
    const stop = connectEvents({
      client,
      queryClient: qc,
      createEventSource: props.createEventSource,
      onState: (s) => {
        setConnection(s);
        if (s === 'unauthenticated') expire();
      },
      probeSession: async () => {
        try {
          await client.get('/session');
          return true;
        } catch (e) {
          return !(
            typeof e === 'object' &&
            e !== null &&
            (e as { status?: number }).status === 401
          );
        }
      },
    });
    return stop;
  }, [authed, client, qc, expire, props.createEventSource]);

  const value = useMemo(() => ({ connection }), [connection]);
  return (
    <ES.Provider value={props.createEventSource}>
      <C.Provider value={value}>{props.children}</C.Provider>
    </ES.Provider>
  );
}
