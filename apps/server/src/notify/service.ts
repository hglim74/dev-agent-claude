import type { Clock, TimerHandle } from '../adapters/host/clock.js';
import type { PushSender, SendResult, SlackSender } from '../adapters/notify/types.js';
import type { Masker } from '../config/secrets/index.js';
import {
  createDelivery,
  createNotification,
  deletePushSubscription,
  getDelivery,
  getNotification,
  getProject,
  getPushSubscription,
  getTicket,
  listDueDeliveries,
  listNotificationsWithoutDeliveries,
  listPushSubscriptions,
  listUnresolvedRequestsBefore,
  markDeliveryAttemptFailed,
  markDeliveryFailed,
  markDeliverySent,
  touchPushSubscriptionSuccess,
  type CreateNotificationInput,
  type DeliveryRow,
  type NotificationRow,
  type RepoDeps,
} from '../db/repos/index.js';
import type { EventBus } from '../events/bus.js';
import type { ModuleLogger } from '../logging/index.js';
import { composePushPayload, composeSlackText, linkFor, type ComposeContext } from './compose.js';
import { channelsFor, type Severity } from './rules.js';

// 04 11절·12 11.2절·16 ERR-EXT-8: 알림 사건 → 앱 내 알림 행 + 웹 푸시·Slack 발송 기록(재시도 포함).
// 발송 실패는 작업·티켓 상태에 영향을 주지 않고 발송 기록에만 남는다.

/** 실패 뒤 재시도 간격: 10초, 60초, 300초(최초 1회 + 재시도 3회) */
export const RETRY_DELAYS_MS = [10_000, 60_000, 300_000] as const;
export const REMINDER_AFTER_MS = 24 * 3_600_000;
/** 발송 기록이 없는 알림을 거두는 시간 창(오래된 알림을 뒤늦게 보내지 않는다) */
export const SWEEP_WINDOW_MS = 10 * 60_000;
export const TICK_INTERVAL_MS = 5_000;
const REMINDER_EVERY_MS = 60_000;

export interface NotifySettings {
  webPush: boolean;
  slack: boolean;
  slackChannel: string | null;
}

export interface NotifyInput extends CreateNotificationInput {
  /** 자가 장애 등급(`low`는 푸시·Slack 없음 등, 04 11.2절) */
  severity?: Severity;
  /** AI 작업의 진행 알림에 넣는 페르소나 표시 이름 */
  actor?: string | null;
}

export interface NotifyDeps {
  repo: RepoDeps;
  bus: EventBus;
  clock: Clock;
  log: ModuleLogger;
  publicOrigin: string;
  push: PushSender;
  slack: SlackSender;
  masker?: Masker;
  /** 프로젝트(또는 전역)의 유효 설정 `notify.*` */
  settings: (projectId: string | null) => NotifySettings;
}

export class NotificationService {
  private timer: TimerHandle | null = null;
  private running: Promise<void> | null = null;
  private lastReminderAt = 0;
  private stopped = true;
  /** 알림 행 → 푸시·Slack을 만들 때 쓴 부가 정보(등급·담당). 재시작하면 사라져도 무방하다. */
  private readonly extras = new Map<string, { severity?: Severity; actor?: string | null }>();

  constructor(private readonly d: NotifyDeps) {}

  // ---- 알림 만들기 ----

  /** 알림을 만들고 푸시·Slack 발송 기록을 만든다. 같은 `dedupeKey`는 한 번만 만든다. */
  notify(input: NotifyInput): { notification: NotificationRow; created: boolean } {
    const { severity, actor, ...rest } = input;
    const res = createNotification(this.d.repo, rest);
    if (!res.created) return res;
    if (severity || actor) {
      if (this.extras.size >= 1000) this.extras.clear();
      this.extras.set(res.notification.id, {
        ...(severity ? { severity } : {}),
        ...(actor !== undefined ? { actor } : {}),
      });
    }
    try {
      this.fanOut(res.notification);
    } catch (err) {
      this.d.log.error('notify.fanout_failed', '알림 발송 기록 생성 실패', { err });
    }
    this.d.bus.publish({
      type: 'notification.created',
      projectId: res.notification.projectId,
      ticketId: res.notification.ticketId,
      data: { notificationId: res.notification.id, event: res.notification.event },
    });
    this.kick();
    return res;
  }

  /** 사건 표에 따라 푸시(기기별)·Slack 발송 기록을 만든다. 같은 알림에 두 번 부르지 않는다. */
  private fanOut(n: NotificationRow): void {
    const ex = this.extras.get(n.id);
    const rule = channelsFor(n.event, ex?.severity);
    const cfg = this.d.settings(n.projectId);
    if (rule.webPush && cfg.webPush && this.d.push.configured) {
      for (const sub of listPushSubscriptions(this.d.repo)) {
        createDelivery(this.d.repo, {
          notificationId: n.id,
          channel: 'web_push',
          subscriptionId: sub.id,
        });
      }
    }
    if (rule.slack && cfg.slack && this.d.slack.configured) {
      createDelivery(this.d.repo, { notificationId: n.id, channel: 'slack' });
    }
  }

  // ---- 발송 ----

  /** 시각이 된 발송 기록을 모두 처리한다. 동시에 두 번 돌지 않는다. */
  processDue(): Promise<void> {
    if (this.running) return this.running;
    const run: Promise<void> = this.runDue().finally(() => {
      if (this.running === run) this.running = null;
    });
    this.running = run;
    return run;
  }

  private async runDue(): Promise<void> {
    const now = this.d.clock.now();
    for (const n of listNotificationsWithoutDeliveries(this.d.repo, now - SWEEP_WINDOW_MS)) {
      try {
        this.fanOut(n);
      } catch (err) {
        this.d.log.error('notify.fanout_failed', '알림 발송 기록 생성 실패', { err });
      }
    }
    for (const delivery of listDueDeliveries(this.d.repo)) {
      await this.deliver(delivery);
    }
  }

  private kick(): void {
    if (this.stopped) return;
    void this.processDue().catch((err: unknown) =>
      this.d.log.error('notify.process_failed', '알림 발송 처리 실패', { err }),
    );
  }

  private context(n: NotificationRow): ComposeContext & { ticketId: string | null } {
    const ticket = n.ticketId ? getTicket(this.d.repo, n.ticketId) : undefined;
    const projectId = n.projectId ?? ticket?.projectId ?? null;
    const project = projectId ? getProject(this.d.repo, projectId) : undefined;
    const mask = (s: string): string => (this.d.masker ? this.d.masker.mask(s) : s);
    return {
      event: n.event,
      summary: mask(n.title),
      projectName: project?.name ?? null,
      ticketKey: ticket?.key ?? null,
      ticketTitle: ticket ? mask(ticket.title) : null,
      ticketId: ticket?.id ?? null,
      link: linkFor({ event: n.event, ticketKey: ticket?.key ?? null, commentId: n.commentId }),
      actor: this.extras.get(n.id)?.actor ?? null,
      publicOrigin: this.d.publicOrigin,
    };
  }

  private async send(delivery: DeliveryRow, n: NotificationRow): Promise<SendResult | 'gone_sub'> {
    const ctx = this.context(n);
    if (delivery.channel === 'web_push') {
      const sub = delivery.subscriptionId
        ? getPushSubscription(this.d.repo, delivery.subscriptionId)
        : undefined;
      if (!sub) return 'gone_sub';
      const res = await this.d.push.send(
        { endpoint: sub.endpoint, p256dh: sub.p256dh, auth: sub.auth },
        composePushPayload(ctx),
      );
      if (res.ok) touchPushSubscriptionSuccess(this.d.repo, sub.id);
      return res;
    }
    return this.d.slack.post(
      { text: composeSlackText(ctx) },
      this.d.settings(n.projectId).slackChannel,
    );
  }

  private async deliver(delivery: DeliveryRow): Promise<void> {
    const { repo, clock, log } = this.d;
    const n = getNotification(repo, delivery.notificationId);
    if (!n) {
      markDeliveryFailed(repo, delivery.id, '알림이 삭제되었습니다.');
      return;
    }
    let res: SendResult | 'gone_sub';
    try {
      res = await this.send(delivery, n);
    } catch (e) {
      res = { ok: false, status: null, error: e instanceof Error ? e.message : String(e) };
    }
    if (res === 'gone_sub') {
      markDeliveryFailed(repo, delivery.id, '푸시 구독이 삭제되었습니다.');
      return;
    }
    if (res.ok) {
      markDeliverySent(repo, delivery.id);
      return;
    }
    const error = this.d.masker ? this.d.masker.mask(res.error) : res.error;
    if (res.gone && delivery.subscriptionId) {
      // ERR-EXT-8: 404·410은 구독을 지운다. 재시도해도 소용없으므로 기록을 닫는다.
      markDeliveryFailed(repo, delivery.id, `구독 만료(${res.status})`);
      deletePushSubscription(repo, delivery.subscriptionId);
      log.info('notify.subscription_removed', '만료된 푸시 구독을 지웠습니다.', {
        subscriptionId: delivery.subscriptionId,
        status: res.status,
      });
      return;
    }
    const delay = RETRY_DELAYS_MS[Math.min(delivery.attemptCount, RETRY_DELAYS_MS.length - 1)]!;
    const state = markDeliveryAttemptFailed(repo, delivery.id, error, clock.now() + delay);
    const after = getDelivery(repo, delivery.id);
    log.warn('notify.delivery_failed', '알림 발송 실패', {
      channel: delivery.channel,
      notificationId: delivery.notificationId,
      attempt: after?.attemptCount,
      state,
      error,
    });
  }

  // ---- 24시간 재알림 ----

  /** 24시간 넘게 열려 있는 질문·승인 요청마다 요청당 1회만 재알림한다(`dedupeKey`). */
  sweepReminders(): number {
    const { repo, clock } = this.d;
    let made = 0;
    for (const r of listUnresolvedRequestsBefore(repo, clock.now() - REMINDER_AFTER_MS)) {
      const ticket = getTicket(repo, r.ticketId);
      if (!ticket) continue;
      const what = r.kind === 'question' ? '질문' : '승인 요청';
      const res = this.notify({
        event: 'reminder',
        projectId: ticket.projectId,
        ticketId: ticket.id,
        title: `${what}에 24시간 넘게 답이 없습니다: ${ticket.title}`,
        dedupeKey: `reminder:${r.id}`,
      });
      if (res.created) made += 1;
    }
    return made;
  }

  // ---- 주기 실행 ----

  /** 사건 버스를 구독해 질문·승인 요청 코멘트를 알림으로 바꾼다. 해제 함수를 돌려 준다. */
  attach(): () => void {
    return this.d.bus.subscribe((e) => {
      if (e.type !== 'comment.created' || !e.ticketId) return;
      const data = (e.data ?? {}) as { commentId?: string; kind?: string };
      if (!data.commentId) return;
      const ticket = getTicket(this.d.repo, e.ticketId);
      if (!ticket) return;
      if (data.kind === 'question' || data.kind === 'approval_request') {
        this.notify({
          event: data.kind,
          projectId: ticket.projectId,
          ticketId: ticket.id,
          commentId: data.commentId,
          title:
            data.kind === 'question' ? '질문이 등록되었습니다.' : '승인 요청이 등록되었습니다.',
          dedupeKey: `comment:${data.commentId}`,
        });
      }
    });
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    const loop = (): void => {
      if (this.stopped) return;
      void this.tick().finally(() => {
        if (!this.stopped) this.timer = this.d.clock.setTimer(loop, TICK_INTERVAL_MS);
      });
    };
    this.timer = this.d.clock.setTimer(loop, TICK_INTERVAL_MS);
  }

  async tick(): Promise<void> {
    try {
      const now = this.d.clock.now();
      if (now - this.lastReminderAt >= REMINDER_EVERY_MS) {
        this.lastReminderAt = now;
        this.sweepReminders();
      }
      await this.processDue();
    } catch (err) {
      this.d.log.error('notify.tick_failed', '알림 주기 처리 실패', { err });
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.timer?.cancel();
    this.timer = null;
    await this.running?.catch(() => undefined);
  }
}
