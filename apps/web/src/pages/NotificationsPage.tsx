import { useState } from 'react';
import type { ReactNode } from 'react';
import { useNavigate } from 'react-router';
import { useInfiniteQuery, useQueryClient } from '@tanstack/react-query';
import type { NotificationItem, Page } from '../api/types';
import { useSession } from '../auth/session';
import { EmptyState, ErrorState, Skeleton } from '../components/states';
import { useToast } from '../components/Toast';
import { ko } from '../messages/ko';
import { LoadMore } from './LogsPage';
import { TimeText, useNow } from './common';

// 13 5.17절 알림(S-21): 읽지 않음 우선 목록, "모두 읽음", 누르면 읽음 처리 후 `link`로 이동.

const l = ko.notifs;

/** 읽지 않은 알림을 앞으로(각 묶음 안의 서버 순서는 유지). */
export function unreadFirst(items: NotificationItem[]): NotificationItem[] {
  return [...items.filter((n) => n.readAt === null), ...items.filter((n) => n.readAt !== null)];
}

/** 서버가 준 경로라도 같은 출처의 앱 경로만 따라간다. */
export function safeInternalLink(link: string): string {
  return /^\/(?![/\\])/.test(link) ? link : '/';
}

export function NotificationsPage(): ReactNode {
  const { client } = useSession();
  const qc = useQueryClient();
  const toast = useToast();
  const navigate = useNavigate();
  const now = useNow();
  const [busy, setBusy] = useState(false);
  const q = useInfiniteQuery({
    queryKey: ['notifications', 'list'],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) =>
      client.get<Page<NotificationItem> & { unreadCount: number }>('/notifications', {
        limit: 50,
        cursor: pageParam,
      }),
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
  const items = q.data?.pages.flatMap((p) => p.items) ?? [];
  const unread = q.data?.pages[0]?.unreadCount ?? 0;
  const refresh = (): void => void qc.invalidateQueries({ queryKey: ['notifications'] });

  const open = async (n: NotificationItem): Promise<void> => {
    if (n.readAt === null) {
      try {
        await client.post(`/notifications/${encodeURIComponent(n.id)}/read`);
        refresh();
      } catch {
        /* 읽음 처리에 실패해도 이동은 한다 */
      }
    }
    void navigate(safeInternalLink(n.link));
  };

  const readAll = async (): Promise<void> => {
    const newest = items[0];
    if (!newest || busy) return;
    setBusy(true);
    try {
      await client.post('/notifications/read-all', { upToId: newest.id });
      refresh();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : ko.states.networkError);
    } finally {
      setBusy(false);
    }
  };

  let body: ReactNode;
  if (q.isLoading) body = <Skeleton lines={4} onRetry={() => void q.refetch()} />;
  else if (q.isError && items.length === 0)
    body = <ErrorState error={q.error} onRetry={() => void q.refetch()} />;
  else if (items.length === 0) body = <EmptyState message={l.empty} />;
  else
    body = (
      <>
        <ul className="plain notif-list">
          {unreadFirst(items).map((n) => (
            <li key={n.id} className={n.readAt === null ? 'notif notif-unread' : 'notif'}>
              <button type="button" className="notif-btn" onClick={() => void open(n)}>
                {n.readAt === null ? <span className="badge">{l.unread}</span> : null}{' '}
                {n.ticketKey ? <strong>{n.ticketKey}</strong> : null} <span>{n.title}</span>{' '}
                <span className="muted">
                  <TimeText at={n.createdAt} now={now} />
                </span>
              </button>
            </li>
          ))}
        </ul>
        <LoadMore
          hasNext={!!q.hasNextPage}
          fetching={q.isFetchingNextPage}
          onMore={() => void q.fetchNextPage()}
        />
      </>
    );

  return (
    <section className="page notifications">
      <div className="page-head">
        <h1>{l.title}</h1>
        <button
          type="button"
          className="btn"
          disabled={busy || unread === 0}
          onClick={() => void readAll()}
        >
          {l.readAll}
        </button>
      </div>
      {body}
    </section>
  );
}
