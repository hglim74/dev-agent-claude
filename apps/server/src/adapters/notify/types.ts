// 04 11절·11 4.3절: 외부 알림 채널 어댑터의 계약. 도메인은 이 인터페이스만 안다.

/** 발송 한 번의 결과. 던지지 않고 값으로 돌려 준다. */
export type SendResult =
  | { ok: true }
  | {
      ok: false;
      /** HTTP 상태(없으면 네트워크 오류) */
      status: number | null;
      error: string;
      /** 404·410: 구독이 만료됐다(구독을 지운다) */
      gone?: boolean;
    };

export interface PushTarget {
  endpoint: string;
  p256dh: string;
  auth: string;
}

/** 푸시에 담는 본문. 프로젝트명·티켓키·제목·사건 종류와 이동 경로만(04 11.2절) */
export interface PushPayload {
  title: string;
  body: string;
  /** 같은 티켓의 알림을 묶는 키 */
  tag: string;
  /** 눌렀을 때 열 웹 경로 */
  link: string;
}

export interface PushSender {
  /** VAPID 키가 설정돼 있어 보낼 수 있는지 */
  readonly configured: boolean;
  send(target: PushTarget, payload: PushPayload): Promise<SendResult>;
}

export interface SlackMessage {
  text: string;
}

/** Slack은 발송 전용이다. 읽기 메서드는 이 인터페이스에 두지 않는다(X10, SEC-15). */
export interface SlackSender {
  readonly configured: boolean;
  /** `channel`은 봇 토큰 방식에서만 쓴다(Webhook은 URL이 채널을 정한다) */
  post(message: SlackMessage, channel: string | null): Promise<SendResult>;
}

/** SEC-15 ①: 서버가 임의 주소로 요청하지 않도록 푸시 `endpoint`의 호스트를 제한한다. */
const PUSH_HOST_EXACT = new Set(['fcm.googleapis.com', 'updates.push.services.mozilla.com']);
const PUSH_HOST_SUFFIX = ['.push.apple.com', '.notify.windows.com'];

export function isAllowedPushEndpoint(endpoint: string): boolean {
  let u: URL;
  try {
    u = new URL(endpoint);
  } catch {
    return false;
  }
  if (u.protocol !== 'https:' || u.username !== '' || u.password !== '') return false;
  if (u.port !== '' && u.port !== '443') return false;
  const host = u.hostname.toLowerCase();
  return PUSH_HOST_EXACT.has(host) || PUSH_HOST_SUFFIX.some((s) => host.endsWith(s));
}
