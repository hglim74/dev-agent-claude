import { createContext, useCallback, useContext, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { ko } from '../messages/ko';

// 13 10절: 성공은 3초, 오류는 닫을 때까지. 오류를 Toast로만 알리지 않는다(해당 위치에도 남김은 호출자 몫).

export interface ToastItem {
  id: number;
  kind: 'success' | 'error';
  message: string;
}

interface ToastApi {
  success: (message: string) => void;
  error: (message: string) => void;
  dismiss: (id: number) => void;
}

const Ctx = createContext<ToastApi | null>(null);

export function useToast(): ToastApi {
  const v = useContext(Ctx);
  if (!v) throw new Error('ToastProvider가 필요합니다.');
  return v;
}

export const SUCCESS_TOAST_MS = 3000;

export function ToastProvider(props: { children: ReactNode }): ReactNode {
  const [items, setItems] = useState<ToastItem[]>([]);
  const seq = useRef(0);
  const dismiss = useCallback((id: number) => setItems((l) => l.filter((t) => t.id !== id)), []);
  const push = useCallback(
    (kind: ToastItem['kind'], message: string) => {
      seq.current += 1;
      const id = seq.current;
      setItems((l) => [...l, { id, kind, message }]);
      if (kind === 'success') setTimeout(() => dismiss(id), SUCCESS_TOAST_MS);
    },
    [dismiss],
  );
  const api = useMemo<ToastApi>(
    () => ({
      success: (m) => push('success', m),
      error: (m) => push('error', m),
      dismiss,
    }),
    [push, dismiss],
  );
  return (
    <Ctx.Provider value={api}>
      {props.children}
      <div className="toasts" aria-label={ko.toast.region}>
        <div aria-live="polite">
          {items
            .filter((t) => t.kind === 'success')
            .map((t) => (
              <div key={t.id} className="toast toast-success">
                {t.message}
              </div>
            ))}
        </div>
        <div role="alert">
          {items
            .filter((t) => t.kind === 'error')
            .map((t) => (
              <div key={t.id} className="toast toast-error">
                <span>{t.message}</span>
                <button
                  type="button"
                  className="btn btn-small"
                  aria-label={ko.toast.dismiss}
                  onClick={() => dismiss(t.id)}
                >
                  ✕
                </button>
              </div>
            ))}
        </div>
      </div>
    </Ctx.Provider>
  );
}
