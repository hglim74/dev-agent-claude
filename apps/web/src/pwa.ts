import { registerSW } from 'virtual:pwa-register';

// 13 7절: 서비스 워커는 앱 셸만 캐시한다(SEC-14). 새 버전은 사용자가 누를 때만 적용한다.
type Listener = () => void;
const listeners = new Set<Listener>();
let updateSW: ((reload?: boolean) => Promise<void>) | null = null;
let needed = false;

export function initPwa(): void {
  if (updateSW || !('serviceWorker' in navigator)) return;
  // 알림 클릭 때 서비스 워커가 직접 이동하지 못하면 메시지로 경로를 보낸다(같은 출처 경로만).
  navigator.serviceWorker.addEventListener('message', (ev: MessageEvent) => {
    const d = ev.data as { type?: unknown; link?: unknown } | null;
    if (d?.type === 'navigate' && typeof d.link === 'string' && /^\/(?![/\\])/.test(d.link)) {
      window.location.assign(d.link);
    }
  });
  updateSW = registerSW({
    onNeedRefresh() {
      needed = true;
      for (const l of listeners) l();
    },
  });
}

export function onNeedRefresh(l: Listener): () => void {
  listeners.add(l);
  if (needed) l();
  return () => listeners.delete(l);
}

export function applyUpdate(): Promise<void> {
  return updateSW ? updateSW(true) : Promise.resolve();
}
