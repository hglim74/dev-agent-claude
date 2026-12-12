import { useEffect } from 'react';

// 13 11절 PC 단축키: `c` 새 티켓, `/` 검색, `g d` 대시보드, `g i` 내 대기.
// 입력 중에는 비활성이고 승인·삭제 단축키는 없다. 계정 화면에서 끌 수 있다.

export const SHORTCUTS_KEY = 'devserver.shortcuts';

export function shortcutsEnabled(): boolean {
  try {
    return globalThis.localStorage?.getItem(SHORTCUTS_KEY) !== 'off';
  } catch {
    return true;
  }
}

function isTyping(t: EventTarget | null): boolean {
  if (!(t instanceof HTMLElement)) return false;
  return t.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(t.tagName);
}

export interface ShortcutActions {
  newTicket: () => void;
  focusSearch: () => void;
  dashboard: () => void;
  inbox: () => void;
}

export function useShortcuts(a: ShortcutActions): void {
  useEffect(() => {
    let pendingG = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onKey = (e: KeyboardEvent): void => {
      if (e.ctrlKey || e.metaKey || e.altKey || isTyping(e.target) || !shortcutsEnabled()) return;
      if (e.target instanceof HTMLElement && e.target.closest('[role=dialog],[role=alertdialog]'))
        return;
      if (pendingG) {
        pendingG = false;
        clearTimeout(timer);
        if (e.key === 'd') {
          e.preventDefault();
          a.dashboard();
        } else if (e.key === 'i') {
          e.preventDefault();
          a.inbox();
        }
        return;
      }
      if (e.key === 'g') {
        pendingG = true;
        timer = setTimeout(() => {
          pendingG = false;
        }, 1500);
      } else if (e.key === 'c') {
        e.preventDefault();
        a.newTicket();
      } else if (e.key === '/') {
        e.preventDefault();
        a.focusSearch();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => {
      clearTimeout(timer);
      document.removeEventListener('keydown', onKey);
    };
  }, [a]);
}
