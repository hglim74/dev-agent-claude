import webpush from 'web-push';
import {
  isAllowedPushEndpoint,
  type PushPayload,
  type PushSender,
  type PushTarget,
  type SendResult,
} from './types.js';

// 11 4.3절 SEC-15 ①: VAPID로 서명해 웹 푸시를 보낸다. 허용 호스트 밖 `endpoint`로는 요청하지 않는다.

export interface VapidConfig {
  publicKey: string;
  privateKey: string;
  subject: string;
}

/** `web-push` 라이브러리 호출부(시험이 바꿔 끼운다) */
export type PushTransport = (
  target: PushTarget,
  body: string,
  vapid: VapidConfig,
) => Promise<{ statusCode: number }>;

const defaultTransport: PushTransport = async (target, body, vapid) =>
  webpush.sendNotification(
    { endpoint: target.endpoint, keys: { p256dh: target.p256dh, auth: target.auth } },
    body,
    {
      vapidDetails: {
        subject: vapid.subject,
        publicKey: vapid.publicKey,
        privateKey: vapid.privateKey,
      },
      TTL: 24 * 3600,
      timeout: 10_000,
    },
  );

export class WebPushSender implements PushSender {
  constructor(
    private readonly vapid: VapidConfig | null,
    private readonly transport: PushTransport = defaultTransport,
  ) {}

  get configured(): boolean {
    return this.vapid !== null;
  }

  async send(target: PushTarget, payload: PushPayload): Promise<SendResult> {
    if (!this.vapid) return { ok: false, status: null, error: 'VAPID 키가 설정되지 않았습니다.' };
    if (!isAllowedPushEndpoint(target.endpoint)) {
      return { ok: false, status: null, error: '허용되지 않은 푸시 주소입니다.' };
    }
    try {
      const res = await this.transport(target, JSON.stringify(payload), this.vapid);
      return res.statusCode >= 200 && res.statusCode < 300
        ? { ok: true }
        : { ok: false, status: res.statusCode, error: `HTTP ${res.statusCode}` };
    } catch (e) {
      const status = (e as { statusCode?: unknown }).statusCode;
      const code = typeof status === 'number' ? status : null;
      return {
        ok: false,
        status: code,
        error: code !== null ? `HTTP ${code}` : e instanceof Error ? e.message : String(e),
        ...(code === 404 || code === 410 ? { gone: true } : {}),
      };
    }
  }
}

/** `devserver init`용 VAPID 키 쌍 생성 */
export function generateVapidKeys(): { publicKey: string; privateKey: string } {
  return webpush.generateVAPIDKeys();
}
