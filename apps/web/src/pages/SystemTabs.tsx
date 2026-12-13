import type { ReactNode } from 'react';
import { NavLink } from 'react-router';
import { ko } from '../messages/ko';

// 13 3절: S-24~27은 상단 탭 "상태 | 자원 | 디스크 정리 | 자가 장애"로 오간다.
const TABS = [
  { to: '/system', key: 'status', end: true },
  { to: '/system/resources', key: 'resources', end: false },
  { to: '/system/cleanup', key: 'cleanup', end: false },
  { to: '/incidents', key: 'incidents', end: false },
] as const;

export function SystemTabs(): ReactNode {
  return (
    <nav className="tabs system-tabs" aria-label={ko.system.tabsLabel}>
      {TABS.map((t) => (
        <NavLink
          key={t.key}
          to={t.to}
          end={t.end}
          className={({ isActive }) => `btn${isActive ? ' btn-primary' : ''}`}
        >
          {ko.system.tabs[t.key]}
        </NavLink>
      ))}
    </nav>
  );
}
