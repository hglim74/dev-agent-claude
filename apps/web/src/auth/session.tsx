import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type { ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { ApiClient } from '../api/client';
import { isApiError } from '../api/errors';
import { qk } from '../api/query-keys';
import { disablePush } from '../lib/push';
import type { SessionInfo } from '../api/types';

// 세션 상태: `GET /session`이 진실의 원천이고 `csrfToken`을 클라이언트에 건넨다(13 4절 4항).

export type SessionState =
  | { status: 'loading' }
  | { status: 'anonymous'; setupRequired: boolean }
  | { status: 'error'; message: string }
  | { status: 'authenticated'; session: SessionInfo };

export interface SessionContextValue {
  state: SessionState;
  client: ApiClient;
  /** 세션을 다시 읽는다(403 csrf_failed 뒤 등). */
  refresh: () => Promise<void>;
  /** 로그인 완료 직후 서버가 준 값을 반영한다. */
  adopt: (session: SessionInfo) => void;
  /** 다른 곳에서 401을 받았을 때 */
  expire: () => void;
  logout: () => Promise<void>;
}

const Ctx = createContext<SessionContextValue | null>(null);

export function useSession(): SessionContextValue {
  const v = useContext(Ctx);
  if (!v) throw new Error('SessionProvider가 필요합니다.');
  return v;
}

export function SessionProvider(props: { client: ApiClient; children: ReactNode }): ReactNode {
  const { client } = props;
  const qc = useQueryClient();
  const [state, setState] = useState<SessionState>({ status: 'loading' });
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const set = useCallback((s: SessionState) => {
    if (mounted.current) setState(s);
  }, []);

  const refresh = useCallback(async () => {
    try {
      const s = await client.get<SessionInfo>('/session');
      client.setCsrfToken(s.csrfToken);
      qc.setQueryData(qk.session, s);
      set({ status: 'authenticated', session: s });
    } catch (e) {
      client.setCsrfToken(null);
      if (isApiError(e) && e.status === 401) set({ status: 'anonymous', setupRequired: false });
      else if (isApiError(e) && e.code === 'setup_required')
        set({ status: 'anonymous', setupRequired: true });
      else set({ status: 'error', message: isApiError(e) ? e.message : String(e) });
    }
  }, [client, qc, set]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const adopt = useCallback(
    (session: SessionInfo) => {
      client.setCsrfToken(session.csrfToken);
      qc.setQueryData(qk.session, session);
      set({ status: 'authenticated', session });
    },
    [client, qc, set],
  );

  const expire = useCallback(() => {
    client.setCsrfToken(null);
    qc.clear();
    set({ status: 'anonymous', setupRequired: false });
  }, [client, qc, set]);

  const logout = useCallback(async () => {
    try {
      // 13 7절: 로그아웃하면 이 기기의 푸시 구독을 지운다(세션이 있을 때 먼저 서버 구독을 삭제).
      await disablePush(client);
      await client.post<void>('/auth/logout');
    } finally {
      // 4절 7항: 로그아웃하면 임시 저장을 모두 지운다.
      clearDrafts();
      expire();
    }
  }, [client, expire]);

  // 401은 세션 만료로, 403 csrf_failed는 세션 재조회로 처리한다(요청은 자동으로 다시 보내지 않는다).
  useEffect(() => {
    client.setHandlers({
      onUnauthenticated: () => {
        if (client.csrfToken !== null) expire();
      },
      onCsrfFailed: () => void refresh(),
    });
  }, [client, expire, refresh]);

  const value = useMemo(
    () => ({ state, client, refresh, adopt, expire, logout }),
    [state, client, refresh, adopt, expire, logout],
  );
  return <Ctx.Provider value={value}>{props.children}</Ctx.Provider>;
}

export const DRAFT_PREFIX = 'devserver.draft.';

export function clearDrafts(storage: Storage = globalThis.localStorage): void {
  const keys: string[] = [];
  for (let i = 0; i < storage.length; i += 1) {
    const k = storage.key(i);
    if (k?.startsWith(DRAFT_PREFIX)) keys.push(k);
  }
  for (const k of keys) storage.removeItem(k);
}
