import type { ApiClient } from '../api/client';

// 13 7절 웹 푸시 구독. 권한은 사용자가 버튼을 눌렀을 때만 요청한다.
// 순서: `GET /push/public-key` → `PushManager.subscribe` → `POST /push/subscriptions`.

export const PUSH_ID_KEY = 'devserver.pushSubscriptionId';

export type PushSupport = 'ok' | 'unsupported' | 'ios_install';

export type PushEnv = {
  userAgent: string;
  standalone: boolean;
  maxTouchPoints: number;
  hasServiceWorker: boolean;
  hasPushManager: boolean;
  hasNotification: boolean;
};

export function readPushEnv(): PushEnv {
  const nav = globalThis.navigator as Navigator | undefined;
  const standalone =
    (nav as (Navigator & { standalone?: boolean }) | undefined)?.standalone === true ||
    (typeof globalThis.matchMedia === 'function' &&
      globalThis.matchMedia('(display-mode: standalone)').matches);
  return {
    userAgent: nav?.userAgent ?? '',
    standalone,
    maxTouchPoints: nav?.maxTouchPoints ?? 0,
    hasServiceWorker: !!nav && 'serviceWorker' in nav,
    hasPushManager: typeof globalThis.PushManager !== 'undefined',
    hasNotification: typeof globalThis.Notification !== 'undefined',
  };
}

/** iOS·iPadOS 브라우저(홈 화면 앱이 아님)에서는 설치 안내를 먼저 보여 준다. */
export function pushSupport(env: PushEnv): PushSupport {
  const ios =
    /iPad|iPhone|iPod/.test(env.userAgent) ||
    (/Macintosh/.test(env.userAgent) && env.maxTouchPoints > 1);
  if (ios && !env.standalone) return 'ios_install';
  if (!env.hasServiceWorker || !env.hasPushManager || !env.hasNotification) return 'unsupported';
  return 'ok';
}

export function urlBase64ToBytes(b64: string): Uint8Array<ArrayBuffer> {
  const pad = '='.repeat((4 - (b64.length % 4)) % 4);
  const raw = atob((b64 + pad).replace(/-/g, '+').replace(/_/g, '/'));
  const out = new Uint8Array(new ArrayBuffer(raw.length));
  for (let i = 0; i < raw.length; i += 1) out[i] = raw.charCodeAt(i);
  return out;
}

export function deviceLabel(userAgent: string): string {
  const os = /Android/.test(userAgent)
    ? 'Android'
    : /iPhone|iPad|iPod/.test(userAgent)
      ? 'iOS'
      : /Windows/.test(userAgent)
        ? 'Windows'
        : /Mac OS X|Macintosh/.test(userAgent)
          ? 'macOS'
          : /Linux/.test(userAgent)
            ? 'Linux'
            : '기기';
  const br = /Edg\//.test(userAgent)
    ? 'Edge'
    : /Firefox\//.test(userAgent)
      ? 'Firefox'
      : /Chrome\//.test(userAgent)
        ? 'Chrome'
        : /Safari\//.test(userAgent)
          ? 'Safari'
          : '브라우저';
  return `${os} ${br}`;
}

export type EnableResult = 'enabled' | 'denied' | 'unavailable' | 'unsupported';

export async function currentBrowserSubscription(): Promise<PushSubscription | null> {
  if (!('serviceWorker' in navigator)) return null;
  const reg = await navigator.serviceWorker.getRegistration();
  return (await reg?.pushManager.getSubscription()) ?? null;
}

/** 버튼을 눌렀을 때만 호출한다. */
export async function enablePush(client: ApiClient): Promise<EnableResult> {
  if (pushSupport(readPushEnv()) !== 'ok') return 'unsupported';
  const perm = await Notification.requestPermission();
  if (perm !== 'granted') return 'denied';
  let publicKey: string;
  try {
    publicKey = (await client.get<{ publicKey: string }>('/push/public-key')).publicKey;
  } catch {
    return 'unavailable';
  }
  const reg = await navigator.serviceWorker.ready;
  const sub =
    (await reg.pushManager.getSubscription()) ??
    (await reg.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToBytes(publicKey),
    }));
  const json = sub.toJSON();
  const saved = await client.post<{ id: string }>('/push/subscriptions', {
    endpoint: json.endpoint,
    keys: { p256dh: json.keys?.p256dh, auth: json.keys?.auth },
    deviceLabel: deviceLabel(navigator.userAgent),
  });
  try {
    localStorage.setItem(PUSH_ID_KEY, saved.id);
  } catch {
    /* 저장소를 못 써도 구독 자체는 유효하다 */
  }
  return 'enabled';
}

/** 서버 구독 삭제 + 브라우저 `unsubscribe()`. 로그아웃에서도 쓰므로 실패해도 던지지 않는다. */
export async function disablePush(client: ApiClient): Promise<void> {
  let id: string | null = null;
  try {
    id = localStorage.getItem(PUSH_ID_KEY);
  } catch {
    id = null;
  }
  if (id) {
    try {
      await client.delete(`/push/subscriptions/${encodeURIComponent(id)}`);
    } catch {
      /* 이미 지워졌거나 서버에 닿지 못함 */
    }
  }
  try {
    localStorage.removeItem(PUSH_ID_KEY);
    await (await currentBrowserSubscription())?.unsubscribe();
  } catch {
    /* 무시 */
  }
}
