import { useState } from 'react';
import type { ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router';
import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import { isApiError } from '../api/errors';
import type {
  IncidentRecord,
  Page,
  SelfHealStatus,
  SelfUpdateRecord,
  TicketSummary,
} from '../api/types';
import { useSession } from '../auth/session';
import { ApplyStateBadge, GradeBadge, StatusBadge } from '../components/badges';
import { EmptyState, ErrorState, Skeleton } from '../components/states';
import { useToast } from '../components/Toast';
import { formatDateTime } from '../lib/time';
import { ko } from '../messages/ko';
import { LoadMore } from './LogsPage';
import { SystemTabs } from './SystemTabs';

// 13 5.20절 자가 장애(S-27): 장애 티켓 | 발생 기록 | 반영 이력. 이 화면에는 티켓을 만드는 버튼과 수동 롤백 버튼이 없다.
// `incident.updated`·`apply.updated` 이벤트는 쿼리 키 접두 `incident`·`apply`를 무효화한다.

const l = ko.incidents;
type Tab = 'tickets' | 'events' | 'updates';
const TABS: Tab[] = ['tickets', 'events', 'updates'];

export function tabOf(raw: string | null): Tab {
  return TABS.includes(raw as Tab) ? (raw as Tab) : 'tickets';
}

/** 요약 한 줄 아래에 보여 줄 안내(감지·자동 반영·업데이트 프로세스 상태) */
export function statusNotes(s: SelfHealStatus): string[] {
  const notes: string[] = [];
  if (!s.enabled) notes.push(l.detectionOffNote);
  if (!s.autoApply) notes.push(l.autoApplyOffNote);
  if (s.updater === 'not_installed') notes.push(l.updaterMissing, l.noExternalAlert);
  else if (s.updater === 'error') notes.push(l.updaterError);
  return notes;
}

function Summary(props: { s: SelfHealStatus }): ReactNode {
  const { s } = props;
  const g = s.openByGrade;
  return (
    <section aria-label={l.title} className="incident-summary">
      <p>
        {s.enabled ? l.detectionOn : l.detectionOff} ·{' '}
        {s.autoApply ? l.autoApplyOn : l.autoApplyOff} · {l.updaterLabel}{' '}
        {l.updaterState[s.updater] ?? s.updater} · {l.running(s.version.tag)}
      </p>
      <p>
        {l.counts(
          g.critical ?? 0,
          g.high ?? 0,
          g.medium ?? 0,
          g.low ?? 0,
          s.approvalWaiting,
          s.suppressed24h,
        )}
      </p>
      {s.currentUpdate ? (
        <p role="status" className="notice">
          {l.applyingNow(
            s.currentUpdate.tagName ?? s.currentUpdate.toCommitSha.slice(0, 8),
            s.currentUpdate.step,
          )}
        </p>
      ) : null}
      {statusNotes(s).map((n) => (
        <p key={n} className="notice notice-warn">
          {n}
        </p>
      ))}
    </section>
  );
}

function Tickets(): ReactNode {
  const { client } = useSession();
  const qc = useQueryClient();
  const toast = useToast();
  const q = useInfiniteQuery({
    queryKey: ['incident', 'tickets'],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) =>
      client.get<Page<TicketSummary>>('/tickets', {
        origin: 'system',
        limit: 50,
        cursor: pageParam,
      }),
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
  const items = q.data?.pages.flatMap((p) => p.items) ?? [];
  const ack = async (key: string): Promise<void> => {
    try {
      await client.post(`/tickets/${encodeURIComponent(key)}/incident/ack`, undefined, {
        idempotency: true,
      });
      toast.success(l.acked);
      void qc.invalidateQueries({ queryKey: ['incident'] });
      void qc.invalidateQueries({ queryKey: ['tickets'] });
    } catch (e) {
      toast.error(isApiError(e) || e instanceof Error ? e.message : ko.states.networkError);
    }
  };
  if (q.isLoading) return <Skeleton lines={4} onRetry={() => void q.refetch()} />;
  if (q.isError) return <ErrorState error={q.error} onRetry={() => void q.refetch()} />;
  if (items.length === 0) return <EmptyState message={l.noTickets} />;
  return (
    <>
      <table className="ticket-table incident-table">
        <thead>
          <tr>
            <th scope="col">{l.colTicket}</th>
            <th scope="col">{l.colGrade}</th>
            <th scope="col">{l.colTitle}</th>
            <th scope="col">{l.colState}</th>
            <th scope="col">{l.colAction}</th>
          </tr>
        </thead>
        <tbody>
          {items.map((t) => (
            <tr key={t.id}>
              <td>
                <Link to={`/t/${encodeURIComponent(t.key)}`}>{t.key}</Link>
              </td>
              <td>{t.grade ? <GradeBadge grade={t.grade} /> : '—'}</td>
              <td>{t.title}</td>
              <td>
                <StatusBadge ticket={t} />{' '}
                {t.applyState ? <ApplyStateBadge state={t.applyState} /> : null}
              </td>
              <td>
                {t.applyState === 'approval_waiting' ? (
                  <Link className="btn btn-small" to={`/t/${encodeURIComponent(t.key)}/apply`}>
                    {l.review}
                  </Link>
                ) : t.grade === 'critical' && t.status !== 'done' && t.status !== 'canceled' ? (
                  <button type="button" className="btn btn-small" onClick={() => void ack(t.key)}>
                    {l.ack}
                  </button>
                ) : null}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <LoadMore
        hasNext={!!q.hasNextPage}
        fetching={q.isFetchingNextPage}
        onMore={() => void q.fetchNextPage()}
      />
    </>
  );
}

function Events(): ReactNode {
  const { client } = useSession();
  const q = useInfiniteQuery({
    queryKey: ['incident', 'events'],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) =>
      client.get<Page<IncidentRecord>>('/incidents', { limit: 50, cursor: pageParam }),
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
  const items = q.data?.pages.flatMap((p) => p.items) ?? [];
  if (q.isLoading) return <Skeleton lines={4} onRetry={() => void q.refetch()} />;
  if (q.isError) return <ErrorState error={q.error} onRetry={() => void q.refetch()} />;
  if (items.length === 0) return <EmptyState message={l.noEvents} />;
  return (
    <>
      <table className="ticket-table incident-table">
        <thead>
          <tr>
            <th scope="col">{l.colAt}</th>
            <th scope="col">{l.colDetector}</th>
            <th scope="col">{l.colError}</th>
            <th scope="col">{l.colDisposition}</th>
            <th scope="col">{l.colTicket}</th>
          </tr>
        </thead>
        <tbody>
          {items.map((i) => (
            <tr key={i.id}>
              <td>{formatDateTime(i.occurredAt)}</td>
              <td>{i.detector}</td>
              <td>
                <strong>{i.errorClass}</strong> <span className="muted">{i.message}</span>
              </td>
              <td>{l.disposition[i.disposition] ?? i.disposition}</td>
              <td>
                {i.ticketKey ? (
                  <Link to={`/t/${encodeURIComponent(i.ticketKey)}`}>{i.ticketKey}</Link>
                ) : (
                  '—'
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <LoadMore
        hasNext={!!q.hasNextPage}
        fetching={q.isFetchingNextPage}
        onMore={() => void q.fetchNextPage()}
      />
    </>
  );
}

export function UpdatesTable(props: { items: SelfUpdateRecord[] }): ReactNode {
  return (
    <table className="ticket-table incident-table">
      <thead>
        <tr>
          <th scope="col">{l.colAt}</th>
          <th scope="col">{l.colVersion}</th>
          <th scope="col">{l.colMode}</th>
          <th scope="col">{l.colStep}</th>
          <th scope="col">{l.colResult}</th>
          <th scope="col">{l.colSummary}</th>
          <th scope="col">{l.colTicket}</th>
        </tr>
      </thead>
      <tbody>
        {props.items.map((u) => (
          <tr key={u.id}>
            <td>{formatDateTime(u.requestedAt)}</td>
            <td>{u.tagName ?? u.toCommitSha.slice(0, 8)}</td>
            <td>{l.mode[u.mode] ?? u.mode}</td>
            <td>{u.step}/10</td>
            <td>{u.result ? (l.result[u.result] ?? u.result) : l.inProgress}</td>
            <td>{u.failureSummary ?? '—'}</td>
            <td>
              {u.ticketKey ? (
                <Link to={`/t/${encodeURIComponent(u.ticketKey)}/apply`}>{u.ticketKey}</Link>
              ) : (
                '—'
              )}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function Updates(): ReactNode {
  const { client } = useSession();
  const q = useInfiniteQuery({
    queryKey: ['apply', 'history'],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) =>
      client.get<Page<SelfUpdateRecord>>('/self-updates', { limit: 50, cursor: pageParam }),
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
  const items = q.data?.pages.flatMap((p) => p.items) ?? [];
  if (q.isLoading) return <Skeleton lines={4} onRetry={() => void q.refetch()} />;
  if (q.isError) return <ErrorState error={q.error} onRetry={() => void q.refetch()} />;
  if (items.length === 0) return <EmptyState message={l.noUpdates} />;
  return (
    <>
      <UpdatesTable items={items} />
      <LoadMore
        hasNext={!!q.hasNextPage}
        fetching={q.isFetchingNextPage}
        onMore={() => void q.fetchNextPage()}
      />
    </>
  );
}

export function IncidentsPage(): ReactNode {
  const { client } = useSession();
  const [params, setParams] = useSearchParams();
  const [tab, setTab] = useState<Tab>(() => tabOf(params.get('tab')));
  const status = useQuery({
    queryKey: ['incident', 'status'],
    queryFn: () => client.get<SelfHealStatus>('/self-heal/status'),
  });
  const pick = (t: Tab): void => {
    setTab(t);
    setParams({ tab: t }, { replace: true });
  };
  return (
    <section className="page incidents">
      <h1>{ko.system.title}</h1>
      <SystemTabs />
      {status.isLoading ? <Skeleton lines={2} /> : null}
      {status.isError ? (
        <ErrorState error={status.error} onRetry={() => void status.refetch()} />
      ) : null}
      {status.data ? <Summary s={status.data} /> : null}
      <div role="tablist" aria-label={l.tabsLabel} className="tabs">
        {TABS.map((t) => (
          <button
            key={t}
            type="button"
            role="tab"
            aria-selected={tab === t}
            className={`btn${tab === t ? ' btn-primary' : ''}`}
            onClick={() => pick(t)}
          >
            {l.tabs[t]}
          </button>
        ))}
      </div>
      {tab === 'tickets' ? <Tickets /> : tab === 'events' ? <Events /> : <Updates />}
    </section>
  );
}
