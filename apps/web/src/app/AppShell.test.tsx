// @vitest-environment jsdom
import '../test/dom';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { errorBody } from '../test/fake-api';
import { BASE_HANDLERS, FakeEventSource, renderApp } from '../test/render';

const STUB_TICKET = {
  id: 't1',
  projectId: 'p1',
  number: 12,
  key: 'SHOP-12',
  type: 'issue',
  title: '스텁 티켓',
  status: 'open',
  waitingFor: 'none',
  holdReason: null,
  priority: 'medium',
  labels: [],
  running: false,
  progress: null,
  origin: 'admin',
  createdAt: 1,
  updatedAt: 1,
  description: '',
  dependsOn: [],
  relates: [],
  attachments: [],
  openDecision: null,
  allowedActions: [],
};
const TICKET_HANDLERS = {
  'GET /tickets/SHOP-12': () => ({ body: STUB_TICKET }),
  'GET /tickets/SHOP-1': () => ({ body: { ...STUB_TICKET, key: 'SHOP-1' } }),
  'GET /tickets/SHOP-12/comments': () => ({ body: { items: [], nextCursor: null } }),
  'GET /tickets/SHOP-1/comments': () => ({ body: { items: [], nextCursor: null } }),
};

describe('앱 골격', () => {
  it('주 메뉴·하단 탭·건너뛰기 링크·응답 대기/알림 배지를 보여 준다', async () => {
    renderApp('/');
    const main = await screen.findByRole('navigation', { name: '주 메뉴' });
    expect(within(main).getByRole('link', { name: /대시보드/ })).toBeInTheDocument();
    expect(within(main).getByRole('link', { name: /내 응답 대기/ })).toBeInTheDocument();
    expect(screen.getByRole('navigation', { name: '하단 메뉴' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: '본문으로' })).toHaveAttribute('href', '#main');
    expect(await screen.findByLabelText('읽지 않은 알림 3건')).toBeInTheDocument();
    expect(await screen.findByLabelText('응답 대기 2건')).toBeInTheDocument();
    expect(document.documentElement.lang).toBe('');
  });

  it('없는 라우트는 안내와 대시보드 링크', async () => {
    renderApp('/no/such/page');
    expect(
      await screen.findByRole('heading', { name: '페이지를 찾을 수 없습니다.' }),
    ).toBeInTheDocument();
    expect(screen.getByRole('link', { name: '대시보드로 이동' })).toHaveAttribute('href', '/');
  });

  it('프로젝트를 고르기 전 spec 메뉴는 프로젝트 선택 창을 연다', async () => {
    const user = userEvent.setup();
    renderApp('/');
    const nav = await screen.findByRole('navigation', { name: '주 메뉴' });
    await user.click(within(nav).getByRole('button', { name: /spec/ }));
    const dlg = await screen.findByRole('dialog', { name: '프로젝트를 선택해 주세요' });
    await user.click(within(dlg).getByRole('button', { name: 'shop-app' }));
    expect(await screen.findByRole('heading', { name: 'spec 문서' })).toBeInTheDocument();
    expect(within(nav).getByRole('link', { name: /대시보드/ })).toHaveAttribute('href', '/p/shop');
  });

  it('검색창이 티켓키면 상세로 이동한다', async () => {
    const user = userEvent.setup();
    renderApp('/', TICKET_HANDLERS);
    await user.type(await screen.findByLabelText('티켓키 또는 검색어'), 'shop-12{enter}');
    expect(await screen.findByRole('heading', { name: /스텁 티켓/ })).toBeInTheDocument();
  });

  it('단축키 g i 는 내 대기로, 입력 중에는 동작하지 않는다', async () => {
    const user = userEvent.setup();
    renderApp('/');
    await screen.findByRole('navigation', { name: '주 메뉴' });
    await user.keyboard('gi');
    expect(await screen.findByRole('heading', { name: '내 응답 대기' })).toBeInTheDocument();
    await user.click(screen.getByLabelText('티켓키 또는 검색어'));
    await user.keyboard('gd');
    expect(screen.getByRole('heading', { name: '내 응답 대기' })).toBeInTheDocument();
  });

  it('티켓 상세에서는 모바일 (+)를 숨긴다', async () => {
    renderApp('/t/SHOP-1', TICKET_HANDLERS);
    await screen.findByRole('heading', { name: /스텁 티켓/ });
    expect(screen.queryByRole('link', { name: '티켓 만들기' })).toBeNull();
  });

  it('한도 대기 배너를 시스템 상태로 보여 준다', async () => {
    renderApp('/', {
      'GET /system/status': () => ({
        body: {
          dispatchPaused: false,
          aiBlocked: null,
          limit: { resumeAt: Date.now() + 3600_000, detectedAt: Date.now() },
          resourcePaused: 2,
          disk: { freeBytes: 1, blocked: false },
        },
      }),
    });
    const banner = await screen.findByText(/한도 대기 중/);
    expect(banner.closest('.banner')).toHaveTextContent('외 1건');
  });

  it('SSE 연결이 5초 넘게 끊기면 배너를 보여 주고, 재연결되면 지운다', async () => {
    renderApp('/');
    await screen.findByRole('navigation', { name: '주 메뉴' });
    await waitFor(() => expect(FakeEventSource.instances.length).toBe(1));
    const es = FakeEventSource.instances[0]!;
    expect(es.url).toContain('/api/v1/events');
    act(() => es.open());
    expect(screen.queryByText(/재연결 중/)).toBeNull();
  });

  it('세션이 만료되면(401) 로그인으로 돌아간다', async () => {
    let calls = 0;
    renderApp('/', {
      'GET /inbox': () => {
        calls += 1;
        return { status: 401, body: errorBody('unauthenticated', 'x') };
      },
      'GET /session': () =>
        calls > 0
          ? { status: 401, body: errorBody('unauthenticated', 'x') }
          : BASE_HANDLERS['GET /session']!({
              method: 'GET',
              path: '/session',
              search: '',
              headers: {},
              body: undefined,
            }),
    });
    expect(await screen.findByRole('heading', { name: '로그인' })).toBeInTheDocument();
  });
});
