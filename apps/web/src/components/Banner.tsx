import { Link } from 'react-router';
import type { ReactNode } from 'react';
import type { ConnectionState } from '../api/sse';
import type { SystemStatus } from '../api/types';
import { ko } from '../messages/ko';
import { formatClock } from '../lib/time';

// 13 3절: 배너 우선순위 = 연결 끊김 → 운영 반영 중 → 디스크 부족 → AI 배정 중단 → 배정 일시중지
//          → 한도 대기 → 자원 일시정지. 가장 높은 1개와 "외 N건"을 보여 준다.

export interface BannerItem {
  key: string;
  text: string;
  to?: string;
}

export function computeBanners(
  connection: ConnectionState,
  status: SystemStatus | undefined,
  now: number,
): BannerItem[] {
  const items: BannerItem[] = [];
  if (connection === 'down') items.push({ key: 'disconnected', text: ko.banner.disconnected });
  else if (connection === 'too_many_streams')
    items.push({ key: 'streams', text: ko.banner.tooManyStreams });
  if (status?.applying)
    items.push({ key: 'applying', text: ko.banner.applying, to: '/incidents?tab=updates' });
  if (status?.disk.blocked)
    items.push({ key: 'disk', text: ko.banner.diskBlocked, to: '/system/cleanup' });
  if (status?.aiBlocked) items.push({ key: 'ai', text: ko.banner.aiBlocked, to: '/system' });
  if (status?.dispatchPaused)
    items.push({ key: 'dispatch', text: ko.banner.dispatchPaused, to: '/system' });
  if (status?.limit)
    items.push({
      key: 'limit',
      text: ko.banner.limit(formatClock(status.limit.resumeAt, now)),
      to: '/system',
    });
  if (status && status.resourcePaused >= 1)
    items.push({
      key: 'resource',
      text: ko.banner.resourcePaused(status.resourcePaused),
      to: '/system/resources',
    });
  return items;
}

export function Banner(props: { items: BannerItem[] }): ReactNode {
  const [top, ...rest] = props.items;
  if (!top) return null;
  return (
    <div className="banner" role="status" aria-live="polite">
      <span>{top.text}</span>
      {rest.length > 0 ? <span className="muted"> {ko.banner.others(rest.length)}</span> : null}
      {top.to ? (
        <Link className="banner-link" to={top.to}>
          {ko.banner.detail}
        </Link>
      ) : null}
    </div>
  );
}
