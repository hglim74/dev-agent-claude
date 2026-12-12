import type { ReactNode } from 'react';
import { Navigate, Route, Routes, useLocation } from 'react-router';
import { LoginPage } from '../auth/LoginPage';
import { loginPathFor } from '../auth/safe-next';
import { useSession } from '../auth/session';
import { NotFoundPage, PlaceholderPage, Skeleton, ErrorState } from '../components/states';
import { ko } from '../messages/ko';
import { AppShell } from './AppShell';
import { ConnectionProvider } from './connection';
import type { EventSourceFactory } from '../api/sse';

// 13 2.2절 라우트. 화면 본문은 Step 34~ 에서 채우고, 이 단계는 골격과 자리 표시 화면만 둔다.

interface PlaceholderRoute {
  path: string;
  title: string;
}

export const PLACEHOLDER_ROUTES: PlaceholderRoute[] = [
  { path: '/', title: ko.nav.dashboard },
  { path: '/p/:p', title: ko.nav.dashboard },
  { path: '/inbox', title: ko.nav.inbox },
  { path: '/tickets/board', title: '칸반' },
  { path: '/p/:p/board', title: '칸반' },
  { path: '/tickets', title: '리스트' },
  { path: '/p/:p/tickets', title: '리스트' },
  { path: '/tickets/new', title: ko.nav.newTicket },
  { path: '/p/:p/tickets/new', title: ko.nav.newTicket },
  { path: '/t/:t', title: '티켓 상세' },
  { path: '/runs/:id', title: '실행 로그' },
  { path: '/command-runs/:id', title: '실행 로그' },
  { path: '/t/:t/approvals/:id', title: '승인' },
  { path: '/projects', title: '프로젝트 목록' },
  { path: '/projects/new', title: '온보딩' },
  { path: '/projects/import', title: '가져오기' },
  { path: '/projects/:p/setup', title: '프로젝트 설정 마법사' },
  { path: '/p/:p/settings', title: '프로젝트 설정' },
  { path: '/p/:p/spec', title: 'spec 문서' },
  { path: '/t/:t/spec/edit', title: 'spec 편집' },
  { path: '/p/:p/spec/history', title: 'spec 이력' },
  { path: '/p/:p/spec/diff', title: 'spec diff' },
  { path: '/t/:t/diff', title: 'spec diff' },
  { path: '/p/:p/releases', title: '릴리즈' },
  { path: '/p/:p/releases/new', title: '릴리즈 만들기' },
  { path: '/p/:p/logs', title: ko.nav.logs },
  { path: '/logs/audit', title: ko.nav.audit },
  { path: '/logs/notifications', title: '발송 로그' },
  { path: '/notifications', title: ko.nav.notifications },
  { path: '/settings', title: ko.nav.globalSettings },
  { path: '/account', title: ko.nav.accountSecurity },
  { path: '/system', title: ko.nav.system },
  { path: '/system/resources', title: '자원·병렬 실행' },
  { path: '/system/cleanup', title: '디스크 정리' },
  { path: '/incidents', title: '자가 장애' },
  { path: '/t/:t/apply', title: '운영 반영' },
];

/** 세션이 없으면 `/login?next=<원래 경로>`로 보낸다(2.2절). */
function RequireAuth(props: { createEventSource?: EventSourceFactory }): ReactNode {
  const { state, refresh } = useSession();
  const location = useLocation();
  if (state.status === 'loading') {
    return (
      <main id="main" className="main">
        <Skeleton />
      </main>
    );
  }
  if (state.status === 'error') {
    return (
      <main id="main" className="main">
        <ErrorState error={new Error(state.message)} onRetry={() => void refresh()} />
      </main>
    );
  }
  if (state.status === 'anonymous') {
    return (
      <Navigate to={loginPathFor(location.pathname + location.search + location.hash)} replace />
    );
  }
  return (
    <ConnectionProvider createEventSource={props.createEventSource}>
      <AppShell />
    </ConnectionProvider>
  );
}

export function AppRoutes(props: { createEventSource?: EventSourceFactory }): ReactNode {
  return (
    <Routes>
      <Route path="/login" element={<LoginPage />} />
      <Route element={<RequireAuth createEventSource={props.createEventSource} />}>
        {PLACEHOLDER_ROUTES.map((r) => (
          <Route key={r.path} path={r.path} element={<PlaceholderPage title={r.title} />} />
        ))}
        <Route path="*" element={<NotFoundPage />} />
      </Route>
    </Routes>
  );
}
