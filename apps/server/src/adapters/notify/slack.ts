import type { SendResult, SlackMessage, SlackSender } from './types.js';

// 04 6.1절·11 4.3절 SEC-15 ②: Slack은 발송 전용이다. 호출하는 API는 `chat.postMessage`(봇 토큰)와
// Incoming Webhook POST뿐이며, 읽기·이력·이벤트 API는 호출하지 않는다.

export const SLACK_API_BASE = 'https://slack.com/api';

export interface SlackConfig {
  botToken?: string;
  channel?: string;
  webhookUrl?: string;
}

export interface SlackSenderOptions {
  /** 시험이 가짜 서버 주소로 바꾼다 */
  apiBase?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

export class HttpSlackSender implements SlackSender {
  private readonly base: string;
  private readonly doFetch: typeof fetch;
  private readonly timeoutMs: number;

  constructor(
    private readonly cfg: SlackConfig,
    o: SlackSenderOptions = {},
  ) {
    this.base = (o.apiBase ?? SLACK_API_BASE).replace(/\/+$/, '');
    this.doFetch = o.fetch ?? fetch;
    this.timeoutMs = o.timeoutMs ?? 10_000;
  }

  get configured(): boolean {
    return Boolean(this.cfg.webhookUrl) || Boolean(this.cfg.botToken && this.cfg.channel);
  }

  /** 시스템 점검이 보여 줄 채널 기본값(설정 `notify.slackChannel`이 없을 때) */
  get defaultChannel(): string | null {
    return this.cfg.channel ?? null;
  }

  async post(message: SlackMessage, channel: string | null): Promise<SendResult> {
    try {
      if (this.cfg.botToken && (channel ?? this.cfg.channel)) {
        const res = await this.doFetch(`${this.base}/chat.postMessage`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${this.cfg.botToken}`,
            'content-type': 'application/json; charset=utf-8',
          },
          body: JSON.stringify({ channel: channel ?? this.cfg.channel, text: message.text }),
          signal: AbortSignal.timeout(this.timeoutMs),
        });
        if (!res.ok) return { ok: false, status: res.status, error: `HTTP ${res.status}` };
        const body = (await res.json().catch(() => null)) as {
          ok?: boolean;
          error?: string;
        } | null;
        return body?.ok === true
          ? { ok: true }
          : { ok: false, status: res.status, error: `Slack: ${body?.error ?? 'unknown'}` };
      }
      if (this.cfg.webhookUrl) {
        const res = await this.doFetch(this.cfg.webhookUrl, {
          method: 'POST',
          headers: { 'content-type': 'application/json; charset=utf-8' },
          body: JSON.stringify({ text: message.text }),
          signal: AbortSignal.timeout(this.timeoutMs),
        });
        return res.ok
          ? { ok: true }
          : { ok: false, status: res.status, error: `HTTP ${res.status}` };
      }
      return { ok: false, status: null, error: 'Slack이 설정되지 않았습니다.' };
    } catch (e) {
      return { ok: false, status: null, error: e instanceof Error ? e.message : String(e) };
    }
  }
}
