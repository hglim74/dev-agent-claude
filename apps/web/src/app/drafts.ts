import { useCallback, useEffect, useRef } from 'react';
import { DRAFT_PREFIX } from '../auth/session';

// 13 4절 7항: 작성 중인 텍스트는 5초 간격으로 기기에 임시 저장하고 전송 성공 시 지운다.
export const DRAFT_FLUSH_EVENT = 'devserver:flush-drafts';
export const DRAFT_INTERVAL_MS = 5000;

export function loadDraft(key: string): string {
  try {
    return globalThis.localStorage?.getItem(DRAFT_PREFIX + key) ?? '';
  } catch {
    return '';
  }
}

export function removeDraft(key: string): void {
  try {
    globalThis.localStorage?.removeItem(DRAFT_PREFIX + key);
  } catch {
    /* ignore */
  }
}

/** `value`를 5초마다(그리고 새 버전 새로고침 직전에) 저장한다. 빈 값이면 지운다. */
export function useDraft(key: string, value: string): { clear: () => void } {
  const latest = useRef(value);
  latest.current = value;
  const save = useCallback(() => {
    try {
      if (latest.current) globalThis.localStorage?.setItem(DRAFT_PREFIX + key, latest.current);
      else globalThis.localStorage?.removeItem(DRAFT_PREFIX + key);
    } catch {
      /* 저장 불가 환경은 건너뛴다 */
    }
  }, [key]);
  useEffect(() => {
    const t = setInterval(save, DRAFT_INTERVAL_MS);
    window.addEventListener(DRAFT_FLUSH_EVENT, save);
    return () => {
      clearInterval(t);
      window.removeEventListener(DRAFT_FLUSH_EVENT, save);
    };
  }, [save]);
  return { clear: () => removeDraft(key) };
}
