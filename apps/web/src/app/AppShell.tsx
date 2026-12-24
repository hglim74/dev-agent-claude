import { useEffect, useMemo, useRef, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { Link, NavLink, Outlet, useLocation, useNavigate } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { qk } from '../api/query-keys';
import type {
  InboxSummary,
  NotificationsSummary,
  ProjectSummary,
  SystemStatus,
} from '../api/types';
import { useSession } from '../auth/session';
import { Banner, computeBanners } from '../components/Banner';
import { Dialog } from '../components/Dialog';
import { badgeCount } from '../lib/time';
import { ko } from '../messages/ko';
import { useConnection } from './connection';
import { useProjectSelection } from './project-context';
import { resolveSearch } from './search';
import { useShortcuts } from './shortcuts';

// 13 3절 앱 골격: PC 왼쪽 메뉴(220px, 접기 64px), 태블릿 아이콘 레일(64px), 모바일 상단 바 + 하단 탭.
// 한 DOM에서 CSS 브레이크포인트(360~767 / 768~1199 / 1200+)로 배치를 바꾼다.

interface NavEntry {
  key: string;
  label: string;
  icon: string;
  /** 프로젝트가 필요한 메뉴인지 */
  scoped?: boolean;
  to: (slug: string | null) => string;
  badge?: number;
}

function scopedPath(slug: string | null, sub: string): string {
  return slug ? `/p/${encodeURIComponent(slug)}/${sub}` : '/projects';
}

export function AppShell(): ReactNode {
  const { client, state, logout } = useSession();
  const navigate = useNavigate();
  const location = useLocation();
  const { connection } = useConnection();
  const { slug, select } = useProjectSelection();
  const [collapsed, setCollapsed] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [picker, setPicker] = useState<null | { sub: string }>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(t);
  }, []);

  const projects = useQuery({
    queryKey: qk.projects,
    queryFn: () => client.get<{ items: ProjectSummary[] }>('/projects'),
    staleTime: 60_000,
  });
  const inbox = useQuery({
    queryKey: qk.inbox,
    queryFn: () => client.get<InboxSummary>('/inbox'),
  });
  const unread = useQuery({
    queryKey: qk.notifications,
    queryFn: () => client.get<NotificationsSummary>('/notifications', { limit: 1 }),
  });
  const system = useQuery({
    queryKey: qk.systemStatus,
    queryFn: () => client.get<SystemStatus>('/system/status'),
  });

  const inboxCount = inbox.data?.count ?? 0;
  const unreadCount = unread.data?.unreadCount ?? 0;
  const banners = useMemo(
    () => computeBanners(connection, system.data, now),
    [connection, system.data, now],
  );

  const baseTickets = slug ? `/p/${encodeURIComponent(slug)}/tickets` : '/tickets';
  const newTicketPath = slug ? `/p/${encodeURIComponent(slug)}/tickets/new` : '/tickets/new';

  const shortcutActions = useMemo(
    () => ({
      newTicket: () => void navigate(newTicketPath),
      focusSearch: () => searchRef.current?.focus(),
      dashboard: () => void navigate(slug ? `/p/${encodeURIComponent(slug)}` : '/'),
      inbox: () => void navigate('/inbox'),
    }),
    [navigate, newTicketPath, slug],
  );
  useShortcuts(shortcutActions);

  const entries: NavEntry[] = [
    {
      key: 'dashboard',
      label: ko.nav.dashboard,
      icon: '▦',
      to: (s) => (s ? `/p/${encodeURIComponent(s)}` : '/'),
    },
    { key: 'inbox', label: ko.nav.inbox, icon: '❓', to: () => '/inbox', badge: inboxCount },
    { key: 'tickets', label: ko.nav.tickets, icon: '☰', to: () => baseTickets },
    {
      key: 'meetings',
      label: ko.nav.meetings,
      icon: '💬',
      scoped: true,
      to: (s) => scopedPath(s, 'meetings'),
    },
    { key: 'spec', label: ko.nav.spec, icon: '▤', scoped: true, to: (s) => scopedPath(s, 'spec') },
    {
      key: 'release',
      label: ko.nav.release,
      icon: '⇪',
      scoped: true,
      to: (s) => scopedPath(s, 'releases'),
    },
    { key: 'logs', label: ko.nav.logs, icon: '≣', scoped: true, to: (s) => scopedPath(s, 'logs') },
    {
      key: 'settings',
      label: ko.nav.settings,
      icon: '⚙',
      scoped: true,
      to: (s) => scopedPath(s, 'settings'),
    },
  ];

  const onSearch = (e: FormEvent): void => {
    e.preventDefault();
    const input = new FormData(e.currentTarget as HTMLFormElement).get('q');
    const target = resolveSearch(typeof input === 'string' ? input : '', slug);
    if (target) void navigate(target);
  };

  const hideFab =
    /^\/(t\/|projects\/(new|import)|projects\/[^/]+\/setup|tickets\/new|p\/[^/]+\/tickets\/new)/.test(
      location.pathname,
    );

  const username = state.status === 'authenticated' ? state.session.user.username : '';

  const renderEntry = (en: NavEntry): ReactNode => {
    const content = (
      <>
        <span className="nav-icon" aria-hidden="true">
          {en.icon}
        </span>
        <span className="nav-label">{en.label}</span>
        {en.badge ? (
          <span className="count-badge" aria-label={ko.nav.inboxCount(en.badge)}>
            {badgeCount(en.badge)}
          </span>
        ) : null}
      </>
    );
    // 프로젝트를 고르지 않았다면 프로젝트 선택 창을 연다(3절).
    if (en.scoped && !slug) {
      return (
        <button
          type="button"
          className="nav-link"
          onClick={() => setPicker({ sub: en.key === 'release' ? 'releases' : en.key })}
        >
          {content}
        </button>
      );
    }
    return (
      <NavLink className="nav-link" to={en.to(slug)} end={en.key === 'dashboard'}>
        {content}
      </NavLink>
    );
  };

  const moreLinks: { to: string; label: string }[] = [
    { to: '/notifications', label: ko.nav.notifications },
    { to: '/system', label: ko.nav.system },
    { to: '/settings', label: ko.nav.globalSettings },
    { to: '/account', label: ko.nav.accountSecurity },
    { to: '/logs/audit', label: ko.nav.audit },
  ];

  return (
    <div className={`shell${collapsed ? ' shell-collapsed' : ''}`}>
      <a className="skip-link" href="#main">
        {ko.skipToMain}
      </a>

      <header className="topbar">
        <button
          type="button"
          className="icon-btn only-mobile"
          aria-label={ko.nav.openMenu}
          onClick={() => setMoreOpen(true)}
        >
          ≡
        </button>
        <Link to="/" className="brand">
          ◆ <span className="brand-text">{ko.appName}</span>
        </Link>
        <label className="project-select">
          <span className="sr-only">{ko.nav.projectSelect}</span>
          <select
            value={slug ?? ''}
            onChange={(e) => select(e.target.value || null)}
            aria-label={ko.nav.projectSelect}
          >
            <option value="">{ko.common.allProjects}</option>
            {(projects.data?.items ?? []).map((p) => (
              <option key={p.id} value={p.slug}>
                {p.name}
              </option>
            ))}
          </select>
        </label>
        <form className="search" role="search" onSubmit={onSearch}>
          <label className="sr-only" htmlFor="global-search">
            {ko.search.label}
          </label>
          <input
            id="global-search"
            ref={searchRef}
            name="q"
            type="search"
            placeholder={ko.search.placeholder}
            autoComplete="off"
          />
          <button type="submit" className="icon-btn" aria-label={ko.search.submit}>
            🔍
          </button>
        </form>
        <Link className="btn btn-primary only-desktop" to={newTicketPath}>
          {ko.nav.newTicketShort}
        </Link>
        <Link
          className="icon-btn bell"
          to="/notifications"
          aria-label={
            unreadCount > 0 ? ko.nav.unreadNotifications(unreadCount) : ko.nav.notifications
          }
        >
          🔔
          {unreadCount > 0 ? <span className="count-badge">{badgeCount(unreadCount)}</span> : null}
        </Link>
        <div className="account only-desktop">
          <Link to="/account" className="btn btn-link">
            {username || ko.nav.account}
          </Link>
          <button type="button" className="btn btn-link" onClick={() => void logout()}>
            {ko.auth.logout}
          </button>
        </div>
      </header>

      <nav className="sidebar" aria-label={ko.nav.primary}>
        <ul>
          {entries.map((en) => (
            <li key={en.key}>{renderEntry(en)}</li>
          ))}
          <li className="only-wide">
            <NavLink className="nav-link" to="/projects">
              <span className="nav-icon" aria-hidden="true">
                ▣
              </span>
              <span className="nav-label">{ko.nav.projects}</span>
            </NavLink>
          </li>
          <li>
            <button type="button" className="nav-link" onClick={() => setMoreOpen(true)}>
              <span className="nav-icon" aria-hidden="true">
                ≡
              </span>
              <span className="nav-label">{ko.common.more}</span>
            </button>
          </li>
        </ul>
        <button
          type="button"
          className="nav-link collapse-btn only-desktop"
          aria-pressed={collapsed}
          onClick={() => setCollapsed((c) => !c)}
        >
          <span className="nav-icon" aria-hidden="true">
            «
          </span>
          <span className="nav-label">{collapsed ? ko.nav.expand : ko.nav.collapse}</span>
        </button>
      </nav>

      <div className="content">
        <Banner items={banners} />
        <main id="main" tabIndex={-1} className="main">
          <Outlet />
        </main>
      </div>

      {hideFab ? null : (
        <Link className="fab only-mobile" to={newTicketPath} aria-label={ko.nav.newTicket}>
          +
        </Link>
      )}

      <nav className="tabbar" aria-label={ko.nav.mobileTabs}>
        <NavLink to="/" end className="tab">
          <span aria-hidden="true">⌂</span>
          {ko.nav.home}
        </NavLink>
        <NavLink to="/inbox" className="tab">
          <span aria-hidden="true">❓</span>
          {ko.nav.inboxShort}
          {inboxCount > 0 ? <span className="count-badge">{badgeCount(inboxCount)}</span> : null}
        </NavLink>
        <NavLink to={baseTickets} className="tab">
          <span aria-hidden="true">☰</span>
          {ko.nav.tickets}
        </NavLink>
        <NavLink to="/projects" className="tab">
          <span aria-hidden="true">▣</span>
          {ko.nav.projects}
        </NavLink>
        <button type="button" className="tab" onClick={() => setMoreOpen(true)}>
          <span aria-hidden="true">≡</span>
          {ko.common.more}
        </button>
      </nav>

      {moreOpen ? (
        <Dialog title={ko.common.more} onClose={() => setMoreOpen(false)}>
          <ul className="menu-list">
            {moreLinks.map((l) => (
              <li key={l.to}>
                <Link to={l.to} onClick={() => setMoreOpen(false)}>
                  {l.label}
                </Link>
              </li>
            ))}
            <li className="only-mobile">
              <button
                type="button"
                className="btn btn-link"
                onClick={() => {
                  setMoreOpen(false);
                  void logout();
                }}
              >
                {ko.auth.logout}
              </button>
            </li>
          </ul>
        </Dialog>
      ) : null}

      {picker ? (
        <Dialog title={ko.nav.projectPick} onClose={() => setPicker(null)}>
          <ul className="menu-list">
            {(projects.data?.items ?? []).map((p) => (
              <li key={p.id}>
                <button
                  type="button"
                  className="btn btn-link"
                  onClick={() => {
                    select(p.slug);
                    setPicker(null);
                    void navigate(scopedPath(p.slug, picker.sub));
                  }}
                >
                  {p.name}
                </button>
              </li>
            ))}
          </ul>
        </Dialog>
      ) : null}
    </div>
  );
}
