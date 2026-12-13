// @vitest-environment jsdom
import '../test/dom';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import type {
  CleanupCandidates,
  CleanupItemRecord,
  CleanupStatus,
  NotificationItem,
  ResourceSnapshot,
  SystemStatusFull,
} from '../api/types';
import { pushSupport, urlBase64ToBytes, type PushEnv } from '../lib/push';
import { errorBody } from '../test/fake-api';
import { renderApp } from '../test/render';
import { approvalBody, pruneSelection } from './CleanupPage';
import { safeInternalLink, unreadFirst } from './NotificationsPage';
import { levelHigh, levelLow } from './ResourcesPage';
import { shortAgent } from './AccountPage';

const notif = (over: Partial<NotificationItem> = {}): NotificationItem => ({
  id: 'n1',
  event: 'question',
  projectId: 'p1',
  ticketId: 't1',
  ticketKey: 'SHOP-12',
  commentId: 'c1',
  title: '질문이 있습니다',
  link: '/t/SHOP-12#comment-c1',
  readAt: null,
  createdAt: Date.now() - 60_000,
  ...over,
});

const cand = (over: Partial<CleanupItemRecord> = {}): CleanupItemRecord => ({
  id: 'i1',
  runId: 'r1',
  rule: 'downloads',
  path: '/home/u/Downloads/sdk.zip',
  projectId: null,
  sizeBytes: 4_200_000_000,
  modifiedAt: 1000,
  inode: 77,
  state: 'candidate',
  reason: null,
  approvedBy: null,
  approvedAt: null,
  removable: true,
  impact: '다시 내려받아야 함',
  ...over,
});

const sysStatus = (over: Partial<SystemStatusFull> = {}): SystemStatusFull => ({
  dispatchPaused: false,
  aiBlocked: null,
  limit: null,
  resourcePaused: 0,
  disk: { freeBytes: 31e9, blocked: false },
  running: { ai: 2, build: 0 },
  max: { ai: 2, build: 1 },
  queued: 3,
  tools: [{ name: 'git', ok: true, version: '2.43' }],
  helpers: { rootd: 'ok', updater: 'not_installed', monitor: 'error' },
  version: { tag: 'v1.0.0', commit: 'abcdef1234' },
  warnings: [{ code: 'no_external_alert', message: 'Slack이 설정되지 않았습니다.' }],
  lastBackup: null,
  checkedAt: Date.now(),
  ...over,
});

describe('순수 함수', () => {
  it('읽지 않은 알림을 앞으로 보낸다', () => {
    const r = unreadFirst([
      notif({ id: 'a', readAt: 5 }),
      notif({ id: 'b' }),
      notif({ id: 'c', readAt: 6 }),
      notif({ id: 'd' }),
    ]);
    expect(r.map((n) => n.id)).toEqual(['b', 'd', 'a', 'c']);
  });

  it('알림 링크는 같은 출처 경로만 따라간다', () => {
    expect(safeInternalLink('/system/cleanup')).toBe('/system/cleanup');
    expect(safeInternalLink('//evil.example')).toBe('/');
    expect(safeInternalLink('https://evil.example')).toBe('/');
  });

  it('자원 단계 판정: 정지 기준 이하는 pause, 배정 기준 미만은 assign', () => {
    expect(levelLow(2.1, 1.5, 1)).toBe('ok');
    expect(levelLow(1.2, 1.5, 1)).toBe('assign');
    expect(levelLow(0.9, 1.5, 1)).toBe('pause');
    expect(levelLow(null, 1.5, 1)).toBe('ok');
    expect(levelHigh(0.5, 0.75, 1.5)).toBe('ok');
    expect(levelHigh(1, 0.75, 1.5)).toBe('assign');
    expect(levelHigh(1.6, 0.75, 1.5)).toBe('pause');
  });

  it('삭제 승인 본문은 runId와 항목별 id·sizeBytes·modifiedAt·inode만 담는다', () => {
    const items = [cand(), cand({ id: 'i2' }), cand({ id: 'i3', removable: false })];
    const body = approvalBody('r1', items, new Set(['i1', 'i3']));
    expect(body).toEqual({
      runId: 'r1',
      items: [{ id: 'i1', sizeBytes: 4_200_000_000, modifiedAt: 1000, inode: 77 }],
    });
  });

  it('후보가 바뀐 항목의 선택은 푼다', () => {
    const before = [cand(), cand({ id: 'i2' })];
    const after = [cand({ sizeBytes: 1 }), cand({ id: 'i2' })];
    expect([...pruneSelection(new Set(['i1', 'i2']), before, after)]).toEqual(['i2']);
    expect([...pruneSelection(new Set(['i1']), before, [])]).toEqual([]);
  });

  it('User-Agent를 짧게 줄인다', () => {
    expect(shortAgent('Mozilla/5.0 (X11; Linux x86_64) Chrome/120 Safari/537')).toBe(
      'Chrome · Linux',
    );
    expect(shortAgent(null)).toBe('—');
  });

  it('푸시 지원 판정: iOS 브라우저는 설치 안내, 홈 화면 앱은 통과', () => {
    const base: PushEnv = {
      userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Safari',
      standalone: false,
      maxTouchPoints: 5,
      hasServiceWorker: true,
      hasPushManager: true,
      hasNotification: true,
    };
    expect(pushSupport(base)).toBe('ios_install');
    expect(pushSupport({ ...base, standalone: true })).toBe('ok');
    expect(pushSupport({ ...base, userAgent: 'Chrome Linux', hasPushManager: false })).toBe(
      'unsupported',
    );
    expect(
      pushSupport({
        ...base,
        userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X)',
        maxTouchPoints: 5,
      }),
    ).toBe('ios_install');
  });

  it('VAPID 공개키(base64url)를 바이트로 바꾼다', () => {
    expect([...urlBase64ToBytes('AQID')]).toEqual([1, 2, 3]);
    expect([...urlBase64ToBytes('-_8')]).toEqual([251, 255]);
  });
});

describe('서비스 워커 푸시 스크립트', () => {
  const swPath = ['public/push-sw.js', 'apps/web/public/push-sw.js']
    .map((p) => resolve(process.cwd(), p))
    .find((p) => existsSync(p))!;
  const src = readFileSync(swPath, 'utf8');
  function load() {
    const handlers: Record<string, (ev: unknown) => void> = {};
    const shown: { title: string; options: Record<string, unknown> }[] = [];
    const opened: string[] = [];
    const focused: string[] = [];
    const self = {
      location: { origin: 'https://dev.example.com' },
      registration: {
        showNotification: (title: string, options: Record<string, unknown>) => {
          shown.push({ title, options });
          return Promise.resolve();
        },
      },
      clients: {
        matchAll: () =>
          Promise.resolve([
            {
              url: 'https://dev.example.com/tickets',
              focus: () => {
                focused.push('focus');
                return Promise.resolve();
              },
              navigate: (u: string) => {
                focused.push(u);
                return Promise.resolve();
              },
            },
          ]),
        openWindow: (u: string) => {
          opened.push(u);
          return Promise.resolve();
        },
      },
      addEventListener: (t: string, h: (ev: unknown) => void) => {
        handlers[t] = h;
      },
    };
    runInNewContext(src, { self, URL });
    return { handlers, shown, opened, focused, self };
  }

  it('푸시를 받으면 제목·본문·tag·link만 담아 표시하고 외부 링크는 /로 바꾼다', async () => {
    const { handlers, shown } = load();
    let waited: Promise<unknown> = Promise.resolve();
    const payload = {
      title: '[shop] SHOP-12',
      body: '제목 — 질문',
      tag: 'ticket:t1',
      link: 'https://evil.example',
    };
    handlers.push!({
      data: { json: () => payload },
      waitUntil: (p: Promise<unknown>) => (waited = p),
    });
    await waited;
    expect(shown[0]!.title).toBe('[shop] SHOP-12');
    expect(shown[0]!.options.tag).toBe('ticket:t1');
    expect(shown[0]!.options.data).toEqual({ link: '/' });
    expect(shown[0]!.options).not.toHaveProperty('actions');
  });

  it('알림을 누르면 열린 창을 앞으로 가져와 link로 이동한다', async () => {
    const { handlers, focused, opened } = load();
    let waited: Promise<unknown> = Promise.resolve();
    handlers.notificationclick!({
      notification: { close: () => undefined, data: { link: '/system/cleanup' } },
      waitUntil: (p: Promise<unknown>) => (waited = p),
    });
    await waited;
    expect(focused).toEqual(['focus', 'https://dev.example.com/system/cleanup']);
    expect(opened).toEqual([]);
  });
});

describe('알림 화면', () => {
  it('읽지 않은 알림을 먼저 보이고 누르면 읽음 처리 후 link로 이동한다', async () => {
    const user = userEvent.setup();
    const { calls } = renderApp('/notifications', {
      'GET /notifications': () => ({
        body: {
          items: [
            notif({ id: 'old', title: '읽은 알림', readAt: 5 }),
            notif({ id: 'new', title: '안 읽은 알림' }),
          ],
          nextCursor: null,
          unreadCount: 1,
        },
      }),
      'POST /notifications/new/read': () => ({ status: 204 }),
      'GET /tickets/SHOP-12': () => ({ status: 404, body: errorBody('not_found', '없음') }),
    });
    const buttons = await screen.findAllByRole('button', { name: /알림/ });
    expect(buttons[0]).toHaveTextContent('안 읽은 알림');
    await user.click(buttons[0]!);
    await waitFor(() => expect(calls.some((c) => c.path === '/notifications/new/read')).toBe(true));
  });

  it('"모두 읽음"은 가장 최근 알림 ID까지 보낸다', async () => {
    const user = userEvent.setup();
    const { calls } = renderApp('/notifications', {
      'GET /notifications': () => ({
        body: {
          items: [notif({ id: 'top' }), notif({ id: 'b' })],
          nextCursor: null,
          unreadCount: 2,
        },
      }),
      'POST /notifications/read-all': () => ({ status: 204 }),
    });
    await user.click(await screen.findByRole('button', { name: '모두 읽음' }));
    await waitFor(() => {
      const c = calls.find((x) => x.path === '/notifications/read-all');
      expect(c?.body).toEqual({ upToId: 'top' });
    });
  });
});

describe('계정 화면', () => {
  it('세션을 폐기하고 암호 변경이 재인증을 요구하면 재인증 창을 연다', async () => {
    const user = userEvent.setup();
    const { calls } = renderApp('/account', {
      'GET /auth/sessions': () => ({
        body: {
          items: [
            {
              id: 's1',
              userAgent: 'Chrome Linux',
              ip: '1.2.3.4',
              createdAt: 1,
              lastSeenAt: Date.now(),
              expiresAt: 2,
              current: true,
            },
            {
              id: 's2',
              userAgent: 'Firefox Windows',
              ip: '5.6.7.8',
              createdAt: 1,
              lastSeenAt: Date.now(),
              expiresAt: 2,
              current: false,
            },
          ],
        },
      }),
      'GET /push/subscriptions': () => ({ body: { items: [] } }),
      'DELETE /auth/sessions/s2': () => ({ status: 204 }),
      'PUT /auth/password': () => ({ status: 403, body: errorBody('reauth_required', '재인증') }),
    });
    const rows = await screen.findAllByRole('button', { name: '폐기' });
    await user.click(rows[1]!);
    await waitFor(() =>
      expect(calls.some((c) => c.method === 'DELETE' && c.path === '/auth/sessions/s2')).toBe(true),
    );
    await user.type(screen.getByLabelText('새 암호'), 'a-very-long-password');
    await user.click(screen.getByRole('button', { name: '암호 바꾸기' }));
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
  });
});

describe('시스템 화면', () => {
  it('상태·경고·도우미·"외부 백업 없음"을 보이고 배정 일시중지를 확인 1회로 켠다', async () => {
    const user = userEvent.setup();
    const { calls } = renderApp('/system', {
      'GET /system/status': () => ({ body: sysStatus() }),
      'PUT /system/dispatch': () => ({ body: sysStatus({ dispatchPaused: true }) }),
    });
    expect(await screen.findByText(/Slack이 설정되지 않았습니다/)).toBeInTheDocument();
    expect(screen.getByText(/외부 백업 없음/)).toBeInTheDocument();
    expect(screen.getByText('미설치')).toBeInTheDocument();
    expect(screen.getByText(/AI 2\/2/)).toBeInTheDocument();
    await user.click(screen.getByRole('switch', { name: /새 작업 배정 일시중지/ }));
    const dlg = await screen.findByRole('dialog');
    await user.click(within(dlg).getByRole('button', { name: '일시중지' }));
    await waitFor(() => {
      const c = calls.find((x) => x.method === 'PUT' && x.path === '/system/dispatch');
      expect(c?.body).toEqual({ paused: true });
    });
  });

  it('운영 반영 중이면 재개할 수 없다는 안내를 보인다', async () => {
    const user = userEvent.setup();
    renderApp('/system', {
      'GET /system/status': () => ({ body: sysStatus({ dispatchPaused: true }) }),
      'PUT /system/dispatch': () => ({
        status: 409,
        body: errorBody('update_in_progress', '운영 반영 중'),
      }),
    });
    await user.click(await screen.findByRole('switch', { name: /새 작업 배정 일시중지/ }));
    await user.click(
      within(await screen.findByRole('dialog')).getByRole('button', { name: '재개' }),
    );
    expect(await screen.findByText('운영 반영 중입니다.')).toBeInTheDocument();
  });
});

describe('자원 화면', () => {
  const snap = (): ResourceSnapshot => ({
    sampledAt: Date.now(),
    memory: {
      availableGiB: 1.2,
      effectiveGiB: 0.6,
      assign: 1.5,
      pause: 1,
      emergency: 0.5,
      resume: 2,
    },
    load: { value: 0.62, cpuCount: 8, assign: 0.75, pause: 1.5, resume: 0.5 },
    disk: { freeGb: 3, blocked: false, assign: 5, pause: 2, resume: 6 },
    slots: { ai: { running: 2, max: 2 }, build: { running: 0, max: 1 } },
    paused: [
      {
        ticketKey: 'SHOP-15',
        jobId: 'j1',
        ticketId: 't15',
        pause: {
          cause: 'memory',
          detail: { value: 1.2, threshold: 1.5 },
          stage: 'claude',
          pausedAt: Date.now() - 480_000,
          pauseCount: 1,
          promotedAt: null,
        },
      },
    ],
    queuedByReason: { dependency: 2 },
  });

  it('측정값·경고 글자·일시정지 목록을 보이고 "일시정지"는 티켓을 읽어 expected와 함께 보낸다', async () => {
    const user = userEvent.setup();
    const { calls } = renderApp('/system/resources', {
      'GET /system/resources': () => ({ body: snap() }),
      'GET /tickets/SHOP-15': () => ({
        body: { key: 'SHOP-15', status: 'implementing', waitingFor: 'none', holdReason: null },
      }),
      'POST /tickets/SHOP-15/actions/pause': () => ({ body: {} }),
    });
    expect((await screen.findAllByText(/새 작업 대기/)).length).toBe(2);
    expect(screen.getByText('자원 일시정지 1')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '일시정지' }));
    await user.click(
      within(await screen.findByRole('dialog')).getByRole('button', { name: '일시정지' }),
    );
    await waitFor(() => {
      const c = calls.find((x) => x.path === '/tickets/SHOP-15/actions/pause');
      expect(c?.body).toEqual({
        expected: { status: 'implementing', waitingFor: 'none', holdReason: null },
      });
    });
  });
});

describe('디스크 정리 화면', () => {
  const status = (over: Partial<CleanupStatus> = {}): CleanupStatus => ({
    freeGb: 11,
    startGb: 15,
    targetGb: 20,
    autoDelete: true,
    currentRun: null,
    lastRun: null,
    nextAutoAt: null,
    candidates: { count: 2, totalBytes: 5e9, scannedAt: 1, partial: false },
    rootd: 'ok',
    ...over,
  });
  const candidates = (): CleanupCandidates => ({
    runId: 'r1',
    scannedAt: Date.now(),
    expiresAt: Date.now() + 3600_000,
    partial: true,
    items: [cand(), cand({ id: 'i2', path: '/var/lib/x', removable: false, impact: '' })],
  });

  it('선택 없이 열고 삭제 불가는 체크 상자 대신 글자로 보인다', async () => {
    renderApp('/system/cleanup', {
      'GET /cleanup/status': () => ({ body: status({ rootd: 'not_installed' }) }),
      'GET /cleanup/candidates': () => ({ body: candidates() }),
    });
    expect(await screen.findByText('삭제 불가')).toBeInTheDocument();
    expect(screen.getByText('일부만 검색했습니다.')).toBeInTheDocument();
    expect(screen.getByText(/권한 도우미가 없어/)).toBeInTheDocument();
    expect(screen.getAllByRole('checkbox')).toHaveLength(1);
    expect(screen.getByRole('checkbox')).not.toBeChecked();
    expect(screen.getByRole('button', { name: '삭제 검토' })).toBeDisabled();
  });

  it('삭제 검토 → 확인 → 승인 요청에 스냅샷 값을 보낸다', async () => {
    const user = userEvent.setup();
    const { calls } = renderApp('/system/cleanup', {
      'GET /cleanup/status': () => ({ body: status() }),
      'GET /cleanup/candidates': () => ({ body: candidates() }),
      'POST /cleanup/candidates/approve': () => ({ status: 202, body: { cleanupRunId: 'r2' } }),
    });
    await user.click(await screen.findByRole('checkbox'));
    await user.click(screen.getByRole('button', { name: '삭제 검토' }));
    const dlg = await screen.findByRole('alertdialog');
    expect(within(dlg).getByText(/되돌릴 수 없습니다/)).toBeInTheDocument();
    expect(within(dlg).getByText('/home/u/Downloads/sdk.zip')).toBeInTheDocument();
    await user.click(within(dlg).getByRole('button', { name: '삭제' }));
    await waitFor(() => {
      const c = calls.find((x) => x.path === '/cleanup/candidates/approve');
      expect(c?.body).toEqual({
        runId: 'r1',
        items: [{ id: 'i1', sizeBytes: 4_200_000_000, modifiedAt: 1000, inode: 77 }],
      });
    });
  });

  it('409면 아무것도 지워지지 않았음을 알리고 사유를 보이며 선택을 비운다', async () => {
    const user = userEvent.setup();
    renderApp('/system/cleanup', {
      'GET /cleanup/status': () => ({ body: status() }),
      'GET /cleanup/candidates': () => ({ body: candidates() }),
      'POST /cleanup/candidates/approve': () => ({
        status: 409,
        body: errorBody('stale_target', '대상이 바뀜', {
          details: [{ path: '/home/u/Downloads/sdk.zip', message: '스캔 시점의 값과 다릅니다.' }],
        }),
      }),
    });
    await user.click(await screen.findByRole('checkbox'));
    await user.click(screen.getByRole('button', { name: '삭제 검토' }));
    await user.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', { name: '삭제' }),
    );
    expect(await screen.findByText(/아무것도 지워지지 않았습니다/)).toBeInTheDocument();
    expect(screen.getByText('스캔 시점의 값과 다릅니다.')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('checkbox')).not.toBeChecked());
  });

  it('재인증이 필요하면 재인증 창을 연다', async () => {
    const user = userEvent.setup();
    renderApp('/system/cleanup', {
      'GET /cleanup/status': () => ({ body: status() }),
      'GET /cleanup/candidates': () => ({ body: candidates() }),
      'POST /cleanup/candidates/approve': () => ({
        status: 403,
        body: errorBody('reauth_required', '재인증'),
      }),
    });
    await user.click(await screen.findByRole('checkbox'));
    await user.click(screen.getByRole('button', { name: '삭제 검토' }));
    await user.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', { name: '삭제' }),
    );
    expect(await screen.findByLabelText(/암호/)).toBeInTheDocument();
  });

  it('"지금 정리"는 자동 삭제가 꺼져 있으면 후보 수집만 한다고 알리고 409는 이미 정리 중으로 표시한다', async () => {
    const user = userEvent.setup();
    renderApp('/system/cleanup', {
      'GET /cleanup/status': () => ({ body: status({ autoDelete: false }) }),
      'GET /cleanup/candidates': () => ({ body: candidates() }),
      'POST /cleanup/runs': () => ({ status: 409, body: errorBody('cleanup_running', '실행 중') }),
    });
    await user.click(await screen.findByRole('button', { name: '지금 정리' }));
    const dlg = await screen.findByRole('dialog');
    expect(within(dlg).getByText(/미리보기와 후보 수집만 합니다/)).toBeInTheDocument();
    await user.click(within(dlg).getByRole('button', { name: '지금 정리' }));
    expect(await screen.findByText('이미 정리 중입니다.')).toBeInTheDocument();
  });

  it('미리보기·이력 탭은 항목을 보여 준다', async () => {
    const user = userEvent.setup();
    renderApp('/system/cleanup', {
      'GET /cleanup/status': () => ({ body: status() }),
      'GET /cleanup/candidates': () => ({ body: candidates() }),
      'GET /cleanup/preview': () => ({
        body: {
          computedAt: 1,
          estimatedBytes: 2e9,
          items: [
            {
              rule: 'A1',
              path: '/tmp/a',
              projectId: null,
              sizeBytes: 2e9,
              willDelete: false,
              skipReason: '최소 경과 전',
            },
          ],
        },
      }),
      'GET /cleanup/runs': () => ({
        body: {
          items: [
            {
              id: 'r9',
              triggerKind: 'auto',
              autoDelete: true,
              startFreeGb: 11,
              endFreeGb: 20,
              targetGb: 20,
              freedBytes: 9e9,
              result: 'target_reached',
              scannedAt: 1,
              scanPartial: false,
              startedAt: Date.now() - 1000,
              endedAt: Date.now(),
            },
          ],
          nextCursor: null,
        },
      }),
      'GET /cleanup/runs/r9/items': () => ({
        body: {
          items: [cand({ id: 'x', state: 'deleted', path: '/tmp/gone', approvedBy: 'admin' })],
          nextCursor: null,
        },
      }),
    });
    await user.click(await screen.findByRole('tab', { name: '미리보기' }));
    expect(await screen.findByText('최소 경과 전')).toBeInTheDocument();
    await user.click(screen.getByRole('tab', { name: '이력' }));
    await user.click(await screen.findByRole('button', { name: /목표 달성/ }));
    expect(await screen.findByText('/tmp/gone')).toBeInTheDocument();
  });
});
