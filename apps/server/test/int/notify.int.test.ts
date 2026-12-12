/* eslint-disable @typescript-eslint/no-explicit-any -- 응답 JSON을 느슨하게 읽는 시험 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  HttpSlackSender,
  WebPushSender,
  isAllowedPushEndpoint,
} from '../../src/adapters/notify/index.js';
import type {
  PushPayload,
  PushSender,
  PushTarget,
  SendResult,
} from '../../src/adapters/notify/types.js';
import { Masker } from '../../src/config/secrets/index.js';
import {
  createDecisionRequest,
  createUser,
  listDeliveriesOf,
  listNotifications,
  listPushSubscriptions,
  upsertPushSubscription,
} from '../../src/db/repos/index.js';
import { EventBus } from '../../src/events/bus.js';
import { buildApp } from '../../src/http/app.js';
import { registerNotificationRoutes } from '../../src/http/routes/notifications.js';
import { composeSlackText } from '../../src/notify/compose.js';
import { channelsFor } from '../../src/notify/rules.js';
import {
  NotificationService,
  REMINDER_AFTER_MS,
  RETRY_DELAYS_MS,
  type NotifySettings,
} from '../../src/notify/service.js';
import { FakeSlackServer } from '../fakes/slack-server.js';
import { makeKit, nullLog, type Kit } from '../harness/queue-kit.js';

// Step 30: TS-NTF(알림 발송·재시도·구독 삭제), ACC-SLK-1·2(Slack 발송 전용), 알림 API.

class FakePush implements PushSender {
  configured = true;
  sent: { target: PushTarget; payload: PushPayload }[] = [];
  /** endpoint → 다음 응답들(없으면 성공) */
  script = new Map<string, SendResult[]>();
  async send(target: PushTarget, payload: PushPayload): Promise<SendResult> {
    this.sent.push({ target, payload });
    return this.script.get(target.endpoint)?.shift() ?? { ok: true };
  }
}

const FCM = 'https://fcm.googleapis.com/fcm/send/abc';
const MOZ = 'https://updates.push.services.mozilla.com/wpush/v2/xyz';
const ORIGIN = 'https://dev.example.test';
const SECRET_TOKEN = 'xoxb-1234567890-secret-token';

let kit: Kit;
let push: FakePush;
let slackServer: FakeSlackServer;
let svc: NotificationService;
let settings: NotifySettings;
let userId: string;

beforeEach(async () => {
  kit = await makeKit();
  push = new FakePush();
  slackServer = new FakeSlackServer();
  await slackServer.start();
  settings = { webPush: true, slack: true, slackChannel: null };
  userId = createUser(kit.repo, { username: 'admin', passwordHash: 'x' }).id;
  svc = new NotificationService({
    repo: kit.repo,
    bus: new EventBus({ now: () => kit.clock.now() }),
    clock: kit.clock,
    log: nullLog,
    publicOrigin: ORIGIN,
    push,
    slack: new HttpSlackSender(
      { botToken: SECRET_TOKEN, channel: 'C123' },
      { apiBase: `${slackServer.url}/api` },
    ),
    masker: new Masker([SECRET_TOKEN]),
    settings: () => settings,
  });
});

afterEach(async () => {
  await slackServer.stop();
  kit.h.close();
});

function scene() {
  const p = kit.project('shop');
  const t = kit.ticket(p.id, { title: '로그인 잠금' });
  return { p, t };
}

const sub = (endpoint: string) =>
  upsertPushSubscription(kit.repo, { userId, endpoint, p256dh: 'p', auth: 'a', deviceLabel: 'pc' });

describe('사건 표(04 11.2절)', () => {
  it('채널 규칙', () => {
    expect(channelsFor('question')).toEqual({ webPush: true, slack: true });
    expect(channelsFor('stage_progress')).toEqual({ webPush: false, slack: true });
    expect(channelsFor('external_change')).toEqual({ webPush: false, slack: false });
    expect(channelsFor('incident', 'low')).toEqual({ webPush: false, slack: false });
    expect(channelsFor('incident', 'high')).toEqual({ webPush: true, slack: true });
    expect(channelsFor('apply_result', 'low')).toEqual({ webPush: false, slack: true });
    expect(channelsFor('cleanup_done')).toEqual({ webPush: false, slack: true });
  });
});

describe('TS-NTF 발송', () => {
  it('질문은 앱 내 알림 + 푸시(기기마다) + Slack을 60초 안에 보낸다', async () => {
    const { p, t } = scene();
    sub(FCM);
    sub(MOZ);
    const started = kit.clock.now();
    const { notification } = svc.notify({
      event: 'question',
      projectId: p.id,
      ticketId: t.id,
      title: '질문이 등록되었습니다.',
      dedupeKey: 'q1',
    });
    await svc.processDue();
    const rows = listDeliveriesOf(kit.repo, notification.id);
    expect(rows.map((r) => [r.channel, r.state]).sort()).toEqual([
      ['slack', 'sent'],
      ['web_push', 'sent'],
      ['web_push', 'sent'],
    ]);
    expect(kit.clock.now() - started).toBeLessThan(60_000);
    expect(listNotifications(kit.repo)).toHaveLength(1);
    // 푸시 본문: 프로젝트명·티켓키·제목·사건 종류만
    const payload = push.sent[0]!.payload;
    expect(payload.title).toBe(`[shop] ${t.key}`);
    expect(payload.body).toBe('로그인 잠금 — 질문');
    expect(payload.link).toBe(`/t/${t.key}`);
    expect(JSON.stringify(payload)).not.toContain('질문이 등록되었습니다');
  });

  it('같은 dedupeKey는 한 번만 만들고 발송한다', async () => {
    const { p, t } = scene();
    const input = {
      event: 'question' as const,
      projectId: p.id,
      ticketId: t.id,
      title: 'q',
      dedupeKey: 'dup',
    };
    expect(svc.notify(input).created).toBe(true);
    expect(svc.notify(input).created).toBe(false);
    await svc.processDue();
    expect(slackServer.calls).toHaveLength(1);
  });

  it('설정이 꺼져 있으면 보내지 않는다(앱 내 알림은 유지)', async () => {
    const { p, t } = scene();
    sub(FCM);
    settings = { webPush: false, slack: false, slackChannel: null };
    const { notification } = svc.notify({
      event: 'question',
      projectId: p.id,
      ticketId: t.id,
      title: 'q',
      dedupeKey: 'off',
    });
    await svc.processDue();
    expect(listDeliveriesOf(kit.repo, notification.id)).toEqual([]);
    expect(listNotifications(kit.repo)).toHaveLength(1);
  });

  it('Slack만 보내는 사건은 앱 내 알림 없이 Slack으로만 간다', async () => {
    sub(FCM);
    svc.notify({
      event: 'cleanup_done',
      title: '디스크 정리 완료',
      inApp: false,
      dedupeKey: 'c1',
    });
    await svc.processDue();
    expect(push.sent).toHaveLength(0);
    expect(slackServer.calls).toHaveLength(1);
    expect(slackServer.calls[0]!.body.text).toContain(`${ORIGIN}/system/cleanup`);
    expect(listNotifications(kit.repo)).toHaveLength(0);
  });

  it('다른 모듈이 createNotification만 부른 알림도 주기 처리가 거둬 발송한다', async () => {
    const { createNotification } = await import('../../src/db/repos/index.js');
    createNotification(kit.repo, {
      event: 'action_required',
      title: '디스크 부족으로 새 작업을 멈췄습니다.',
      dedupeKey: 'system:disk',
    });
    await svc.tick();
    expect(slackServer.calls).toHaveLength(1);
  });
});

describe('재시도·구독 삭제(ERR-EXT-8)', () => {
  it('푸시 실패는 10초·60초·300초 뒤 재시도하고 4번째 실패에서 닫는다', async () => {
    const { p, t } = scene();
    const s = sub(FCM);
    push.script.set(FCM, Array(4).fill({ ok: false, status: 500, error: 'HTTP 500' }));
    const { notification } = svc.notify({
      event: 'question',
      projectId: p.id,
      ticketId: t.id,
      title: 'q',
      dedupeKey: 'r1',
    });
    const wp = () =>
      listDeliveriesOf(kit.repo, notification.id).find((d) => d.channel === 'web_push')!;
    await svc.processDue();
    expect(wp().state).toBe('pending');
    expect(wp().nextAttemptAt).toBe(kit.clock.now() + RETRY_DELAYS_MS[0]);
    await svc.processDue(); // 아직 시각이 안 됨
    expect(wp().attemptCount).toBe(1);
    for (const [i, delay] of RETRY_DELAYS_MS.entries()) {
      kit.clock.advance(delay);
      await svc.processDue();
      expect(wp().attemptCount).toBe(i + 2);
    }
    expect(wp().state).toBe('failed');
    expect(wp().lastError).toContain('500');
    expect(push.sent).toHaveLength(4);
    expect(listPushSubscriptions(kit.repo).map((x) => x.id)).toEqual([s.id]);
  });

  it('404·410이면 구독을 지우고 재시도하지 않는다', async () => {
    const { p, t } = scene();
    sub(FCM);
    sub(MOZ);
    push.script.set(FCM, [{ ok: false, status: 410, error: 'HTTP 410', gone: true }]);
    const { notification } = svc.notify({
      event: 'question',
      projectId: p.id,
      ticketId: t.id,
      title: 'q',
      dedupeKey: 'gone',
    });
    await svc.processDue();
    expect(listPushSubscriptions(kit.repo).map((x) => x.endpoint)).toEqual([MOZ]);
    const states = listDeliveriesOf(kit.repo, notification.id).map((d) => d.state);
    expect(states.sort()).toEqual(['failed', 'sent', 'sent']);
    kit.clock.advance(RETRY_DELAYS_MS[2]);
    await svc.processDue();
    expect(push.sent.filter((x) => x.target.endpoint === FCM)).toHaveLength(1);
  });

  it('ACC-SLK-2: Slack이 항상 실패해도 3회 재시도 후 기록만 남고 티켓은 그대로다', async () => {
    const { p, t } = scene();
    slackServer.failStatus = 500;
    const { notification } = svc.notify({
      event: 'ticket_done',
      projectId: p.id,
      ticketId: t.id,
      title: '완료',
      dedupeKey: 'done',
    });
    await svc.processDue();
    for (const delay of RETRY_DELAYS_MS) {
      kit.clock.advance(delay);
      await svc.processDue();
    }
    const d = listDeliveriesOf(kit.repo, notification.id)[0]!;
    expect(d.state).toBe('failed');
    expect(d.attemptCount).toBe(4);
    expect(slackServer.calls).toHaveLength(4);
    const { getTicket } = await import('../../src/db/repos/index.js');
    expect(getTicket(kit.repo, t.id)!.status).toBe(t.status);
    expect(listNotifications(kit.repo)).toHaveLength(1);
  });

  it('발송기가 예외를 던져도 처리가 계속된다', async () => {
    const { p, t } = scene();
    sub(FCM);
    push.send = () => Promise.reject(new Error('boom'));
    const { notification } = svc.notify({
      event: 'question',
      projectId: p.id,
      ticketId: t.id,
      title: 'q',
      dedupeKey: 'throw',
    });
    await svc.processDue();
    const rows = listDeliveriesOf(kit.repo, notification.id);
    expect(rows.find((r) => r.channel === 'slack')!.state).toBe('sent');
    expect(rows.find((r) => r.channel === 'web_push')!.lastError).toBe('boom');
  });
});

describe('ACC-SLK-1 Slack 발송 전용', () => {
  it('chat.postMessage만 호출하고 읽기 호출은 0건이다. 메시지에 선택지·버튼이 없고 링크는 1개다', async () => {
    const { p, t } = scene();
    const cid = await commentOf(t.id);
    svc.notify({
      event: 'question',
      projectId: p.id,
      ticketId: t.id,
      commentId: cid,
      title: `선택지 1: 허용\n선택지 2: 거부\n${'가'.repeat(900)}\n3줄\n4줄`,
      dedupeKey: 'slk',
      actor: '구현 BE',
    });
    await svc.processDue();
    slackServer.expectNoReads();
    expect(slackServer.forbidden).toEqual([]);
    const call = slackServer.calls[0]!;
    expect(call.path).toBe('/api/chat.postMessage');
    expect(call.authorization).toBe(`Bearer ${SECRET_TOKEN}`);
    expect(call.body.channel).toBe('C123');
    expect(Object.keys(call.body).sort()).toEqual(['channel', 'text']); // blocks·attachments(버튼) 없음
    const lines = String(call.body.text).split('\n');
    expect(lines[0]).toBe(`[shop] ${t.key} 로그인 잠금 — 질문(구현 BE)`);
    expect(lines[lines.length - 1]).toBe(`답변은 웹에서: ${ORIGIN}/t/${t.key}#comment-${cid}`);
    expect(String(call.body.text).match(/https?:\/\//g)).toHaveLength(1);
    const summary = lines.slice(1, -1).join('\n');
    expect(summary.length).toBeLessThanOrEqual(500);
    expect(lines.length - 2).toBeLessThanOrEqual(3);
  });

  it('비밀값은 가려진다', async () => {
    svc.notify({
      event: 'action_required',
      title: `토큰 ${SECRET_TOKEN} 확인 필요`,
      dedupeKey: 'mask',
    });
    await svc.processDue();
    expect(String(slackServer.calls[0]!.body.text)).not.toContain(SECRET_TOKEN);
  });

  it('Webhook 방식도 POST만 한다', async () => {
    const hook = new HttpSlackSender({ webhookUrl: `${slackServer.url}/hook/T/B/X` });
    expect(hook.configured).toBe(true);
    expect(await hook.post({ text: 'hi' }, null)).toEqual({ ok: true });
    expect(slackServer.calls[0]!.path).toBe('/hook/T/B/X');
    slackServer.expectNoReads();
  });

  it('설정이 없으면 configured=false이고 보내지 않는다', async () => {
    const none = new HttpSlackSender({});
    expect(none.configured).toBe(false);
    expect((await none.post({ text: 'x' }, null)).ok).toBe(false);
  });

  it('티켓 없는 알림은 해당 웹 화면 링크를 쓰고 진행 알림은 답변 안내가 없다', () => {
    const text = composeSlackText({
      event: 'stage_progress',
      summary: '분석 단계 시작',
      projectName: 'shop',
      ticketKey: 'SHOP-1',
      ticketTitle: 't',
      link: '/t/SHOP-1',
      publicOrigin: ORIGIN,
    });
    expect(text.split('\n').pop()).toBe(`${ORIGIN}/t/SHOP-1`);
    expect(text).not.toContain('답변은 웹에서');
  });
});

describe('24시간 재알림', () => {
  it('미해결 질문은 24시간 뒤 요청당 1회만 재알림한다', async () => {
    const { p, t } = scene();
    const q = createDecisionRequest(kit.repo, {
      ticketId: t.id,
      questionCommentId: await commentOf(t.id),
      mode: 'ask',
      stage: 'plan',
      summary: 's',
      options: [{ no: 1, text: 'a' }],
    });
    expect(svc.sweepReminders()).toBe(0);
    kit.clock.advance(REMINDER_AFTER_MS + 1);
    expect(svc.sweepReminders()).toBe(1);
    expect(svc.sweepReminders()).toBe(0);
    const n = listNotifications(kit.repo)[0]!;
    expect(n.event).toBe('reminder');
    expect(n.dedupeKey).toBe(`reminder:${q.id}`);
    expect(n.projectId).toBe(p.id);
    await svc.processDue();
    expect(String(slackServer.calls[0]!.body.text)).toContain('답변은 웹에서');
  });
});

async function commentOf(
  ticketId: string,
  kind: 'question' | 'approval_request' | 'note' = 'question',
): Promise<string> {
  const { createComment } = await import('../../src/db/repos/index.js');
  return createComment(kit.repo, {
    ticketId,
    kind,
    author: 'ai',
    source: 'server',
    body: 'q?',
  }).comment.id;
}

describe('SEC-15 허용 호스트', () => {
  it('허용 호스트만 통과한다', () => {
    for (const ok of [
      FCM,
      MOZ,
      'https://web.push.apple.com/abc',
      'https://wns2-par02p.notify.windows.com/w/?token=x',
    ]) {
      expect(isAllowedPushEndpoint(ok), ok).toBe(true);
    }
    for (const bad of [
      'http://127.0.0.1/x',
      'http://fcm.googleapis.com/x',
      'https://evil.example.com/x',
      'https://fcm.googleapis.com.evil.com/x',
      'https://user:pw@fcm.googleapis.com/x',
      'https://fcm.googleapis.com:8443/x',
      'https://notify.windows.com.evil.net/x',
      'not a url',
    ]) {
      expect(isAllowedPushEndpoint(bad), bad).toBe(false);
    }
  });

  it('WebPushSender는 허용 밖 주소로 요청하지 않고 404·410을 gone으로 알린다', async () => {
    let calls = 0;
    const sender = new WebPushSender(
      { publicKey: 'p', privateKey: 'k', subject: 'mailto:a@b.c' },
      async (target) => {
        calls += 1;
        throw Object.assign(new Error('x'), { statusCode: target.endpoint === FCM ? 410 : 500 });
      },
    );
    const payload = { title: 't', body: 'b', tag: 'x', link: '/' };
    const denied = await sender.send(
      { endpoint: 'https://evil.example/x', p256dh: 'p', auth: 'a' },
      payload,
    );
    expect(denied.ok).toBe(false);
    expect(calls).toBe(0);
    expect(await sender.send({ endpoint: FCM, p256dh: 'p', auth: 'a' }, payload)).toMatchObject({
      ok: false,
      status: 410,
      gone: true,
    });
    expect(await sender.send({ endpoint: MOZ, p256dh: 'p', auth: 'a' }, payload)).toMatchObject({
      ok: false,
      status: 500,
    });
    expect(new WebPushSender(null).configured).toBe(false);
  });
});

describe('사건 버스 연결', () => {
  it('질문·승인 요청 코멘트 사건이 알림이 된다', async () => {
    const { p, t } = scene();
    const bus = (svc as any).d.bus as EventBus;
    const off = svc.attach();
    bus.publish({
      type: 'comment.created',
      projectId: p.id,
      ticketId: t.id,
      data: { commentId: await commentOf(t.id, 'question'), kind: 'question' },
    });
    bus.publish({
      type: 'comment.created',
      projectId: p.id,
      ticketId: t.id,
      data: { commentId: await commentOf(t.id, 'note'), kind: 'note' },
    });
    bus.publish({
      type: 'comment.created',
      projectId: p.id,
      ticketId: t.id,
      data: { commentId: await commentOf(t.id, 'approval_request'), kind: 'approval_request' },
    });
    off();
    const events = listNotifications(kit.repo)
      .map((n) => n.event)
      .sort();
    expect(events).toEqual(['approval_request', 'question']);
  });
});

describe('알림 API(12 11.2절)', () => {
  async function api() {
    const app = buildApp(
      {
        repo: kit.repo,
        clock: kit.clock,
        ids: kit.repo.ids as any,
        bus: new EventBus({ now: () => kit.clock.now() }),
        log: nullLog,
        health: () => ({ ok: true }),
        publicOrigin: ORIGIN,
        clientIpHeader: 'x-forwarded-for',
      },
      (a) => {
        a.addHook('onRequest', async (r) => {
          r.userId = userId;
        });
        registerNotificationRoutes(a, { repo: kit.repo, vapidPublicKey: 'PUBKEY' });
      },
    );
    await app.ready();
    const call = (method: string, url: string, payload?: unknown) =>
      app.inject({
        method: method as any,
        url: `/api/v1${url}`,
        headers: { host: 'dev.example.test', origin: ORIGIN },
        ...(payload !== undefined ? { payload: payload as any } : {}),
      });
    return { app, call };
  }

  it('목록·읽음·모두 읽음', async () => {
    const { p, t } = scene();
    const ids: string[] = [];
    for (const k of ['a', 'b', 'c']) {
      kit.clock.advance(1000);
      ids.push(
        svc.notify({ event: 'question', projectId: p.id, ticketId: t.id, title: k, dedupeKey: k })
          .notification.id,
      );
    }
    svc.notify({ event: 'stage_progress', title: 'slack-only', inApp: false, dedupeKey: 'sp' });
    const { app, call } = await api();
    let r = await call('GET', '/notifications');
    expect(r.statusCode).toBe(200);
    let b = r.json() as any;
    expect(b.items.map((i: any) => i.title)).toEqual(['c', 'b', 'a']);
    expect(b.unreadCount).toBe(3);
    expect(b.items[0]).toMatchObject({ ticketKey: t.key, link: `/t/${t.key}`, readAt: null });
    r = await call('GET', '/notifications?limit=2');
    b = r.json();
    expect(b.items).toHaveLength(2);
    expect(b.nextCursor).toBeTruthy();
    r = await call('GET', `/notifications?limit=2&cursor=${b.nextCursor}`);
    expect((r.json() as any).items.map((i: any) => i.title)).toEqual(['a']);
    expect((await call('POST', `/notifications/${ids[0]}/read`)).statusCode).toBe(204);
    expect(((await call('GET', '/notifications?unreadOnly=true')).json() as any).unreadCount).toBe(
      2,
    );
    expect((await call('POST', '/notifications/read-all', { upToId: ids[1] })).statusCode).toBe(
      204,
    );
    b = (await call('GET', '/notifications?unreadOnly=true')).json();
    expect(b.items.map((i: any) => i.title)).toEqual(['c']);
    expect((await call('POST', '/notifications/nope/read')).statusCode).toBe(404);
    await app.close();
  });

  it('푸시 구독: 허용 호스트만, 같은 endpoint는 갱신(200), 삭제(204)', async () => {
    const { app, call } = await api();
    expect(((await call('GET', '/push/public-key')).json() as any).publicKey).toBe('PUBKEY');
    const bad = await call('POST', '/push/subscriptions', {
      endpoint: 'http://127.0.0.1/x',
      keys: { p256dh: 'p', auth: 'a' },
    });
    expect(bad.statusCode).toBe(400);
    expect((bad.json() as any).error.code).toBe('push_endpoint_denied');
    const ok = await call('POST', '/push/subscriptions', {
      endpoint: FCM,
      keys: { p256dh: 'p', auth: 'a' },
      deviceLabel: '내 폰',
    });
    expect(ok.statusCode).toBe(201);
    const again = await call('POST', '/push/subscriptions', {
      endpoint: FCM,
      keys: { p256dh: 'p2', auth: 'a2' },
    });
    expect(again.statusCode).toBe(200);
    const list = (await call('GET', '/push/subscriptions')).json() as any;
    expect(list.items).toHaveLength(1);
    expect(list.items[0]).not.toHaveProperty('endpoint');
    expect((await call('DELETE', `/push/subscriptions/${list.items[0].id}`)).statusCode).toBe(204);
    expect((await call('DELETE', `/push/subscriptions/${list.items[0].id}`)).statusCode).toBe(404);
    await app.close();
  });

  it('발송 로그는 state 필터로 실패만 볼 수 있다', async () => {
    const { p, t } = scene();
    slackServer.failStatus = 500;
    svc.notify({ event: 'question', projectId: p.id, ticketId: t.id, title: 'q', dedupeKey: 'f1' });
    await svc.processDue();
    for (const delay of RETRY_DELAYS_MS) {
      kit.clock.advance(delay);
      await svc.processDue();
    }
    const { app, call } = await api();
    const b = (await call('GET', '/notification-deliveries?state=failed')).json() as any;
    expect(b.items).toHaveLength(1);
    expect(b.items[0]).toMatchObject({ channel: 'slack', state: 'failed', attemptCount: 4 });
    expect(
      ((await call('GET', '/notification-deliveries?state=sent')).json() as any).items,
    ).toHaveLength(0);
    expect((await call('GET', '/notification-deliveries?state=bogus')).statusCode).toBe(400);
    await app.close();
  });
});
