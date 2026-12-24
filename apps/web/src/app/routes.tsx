import type { ReactNode } from 'react';
import { Navigate, Route, Routes, useLocation } from 'react-router';
import { LoginPage } from '../auth/LoginPage';
import { loginPathFor } from '../auth/safe-next';
import { useSession } from '../auth/session';
import { NotFoundPage, Skeleton, ErrorState } from '../components/states';
import { AppShell } from './AppShell';
import { ConnectionProvider } from './connection';
import { KanbanPage } from '../pages/KanbanPage';
import { TicketCreatePage } from '../pages/TicketCreatePage';
import { TicketDetailPage } from '../pages/TicketDetailPage';
import { TicketListPage } from '../pages/TicketListPage';
import { DashboardPage } from '../pages/DashboardPage';
import { InboxPage } from '../pages/InboxPage';
import { RunLogPage } from '../pages/RunLogPage';
import { ProjectsPage } from '../pages/ProjectsPage';
import { ImportPage, NewProjectPage, SetupWizardPage } from '../pages/WizardPages';
import { GlobalSettingsPage, ProjectSettingsPage } from '../pages/SettingsPage';
import { AuditLogPage, DeliveryLogPage, ProjectLogsPage } from '../pages/LogsPage';
import { NotificationsPage } from '../pages/NotificationsPage';
import { AccountPage } from '../pages/AccountPage';
import { SystemPage } from '../pages/SystemPage';
import { ResourcesPage } from '../pages/ResourcesPage';
import { CleanupPage } from '../pages/CleanupPage';
import { ApprovalPage } from '../pages/ApprovalPage';
import { IncidentsPage } from '../pages/IncidentsPage';
import { ApplyPage } from '../pages/ApplyPage';
import { ReleaseCreatePage, ReleaseDetailPage, ReleaseListPage } from '../pages/ReleasePages';
import { MeetingListPage, MeetingRoomPage } from '../pages/MeetingPages';
import { SpecPage } from '../pages/SpecPage';
import { SpecEditPage } from '../pages/SpecEditPage';
import { SpecDiffPage, SpecHistoryPage } from '../pages/SpecHistoryPage';
import type { EventSourceFactory } from '../api/sse';

// 13 2.2절 라우트. 화면은 pages/에 있다.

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
        <Route path="/tickets" element={<TicketListPage />} />
        <Route path="/p/:p/tickets" element={<TicketListPage />} />
        <Route path="/tickets/board" element={<KanbanPage />} />
        <Route path="/p/:p/board" element={<KanbanPage />} />
        <Route path="/tickets/new" element={<TicketCreatePage />} />
        <Route path="/p/:p/tickets/new" element={<TicketCreatePage />} />
        <Route path="/t/:t" element={<TicketDetailPage />} />
        <Route path="/" element={<DashboardPage />} />
        <Route path="/p/:p" element={<DashboardPage />} />
        <Route path="/inbox" element={<InboxPage />} />
        <Route path="/runs/:id" element={<RunLogPage />} />
        <Route path="/command-runs/:id" element={<RunLogPage />} />
        <Route path="/p/:p/logs" element={<ProjectLogsPage />} />
        <Route path="/logs/audit" element={<AuditLogPage />} />
        <Route path="/logs/notifications" element={<DeliveryLogPage />} />
        <Route path="/projects" element={<ProjectsPage />} />
        <Route path="/projects/new" element={<NewProjectPage />} />
        <Route path="/projects/import" element={<ImportPage />} />
        <Route path="/projects/:p/setup" element={<SetupWizardPage />} />
        <Route path="/p/:p/settings" element={<ProjectSettingsPage />} />
        <Route path="/settings" element={<GlobalSettingsPage />} />
        <Route path="/notifications" element={<NotificationsPage />} />
        <Route path="/account" element={<AccountPage />} />
        <Route path="/system" element={<SystemPage />} />
        <Route path="/system/resources" element={<ResourcesPage />} />
        <Route path="/system/cleanup" element={<CleanupPage />} />
        <Route path="/t/:t/approvals/:id" element={<ApprovalPage />} />
        <Route path="/p/:p/spec" element={<SpecPage />} />
        <Route path="/t/:t/spec/edit" element={<SpecEditPage />} />
        <Route path="/p/:p/spec/history" element={<SpecHistoryPage />} />
        <Route path="/p/:p/spec/diff" element={<SpecDiffPage />} />
        <Route path="/t/:t/diff" element={<SpecDiffPage />} />
        <Route path="/incidents" element={<IncidentsPage />} />
        <Route path="/t/:t/apply" element={<ApplyPage />} />
        <Route path="/p/:p/releases" element={<ReleaseListPage />} />
        <Route path="/p/:p/releases/new" element={<ReleaseCreatePage />} />
        <Route path="/t/:t/release" element={<ReleaseDetailPage />} />
        <Route path="/p/:p/meetings" element={<MeetingListPage />} />
        <Route path="/p/:p/meetings/:id" element={<MeetingRoomPage />} />
        <Route path="*" element={<NotFoundPage />} />
      </Route>
    </Routes>
  );
}
