import { useEffect } from 'react';
import type { ReactNode } from 'react';
import { Link, Navigate, useLocation, useNavigationType, useSearchParams } from 'react-router';
import { useInfiniteQuery } from '@tanstack/react-query';
import { STATUS_LABELS } from '@devserver/shared';
import { qk } from '../api/query-keys';
import type { Page, TicketSummary } from '../api/types';
import { useSession } from '../auth/session';
import { GradeBadge, PriorityIcon, TypeIcon, WaitBadge } from '../components/badges';
import { EmptyState, ErrorState, Skeleton } from '../components/states';
import { ko } from '../messages/ko';
import { BlockedLine, PersonaOf, TimeText, useNow, useProjectScope, waitLabel } from './common';
import { FilterBar } from './FilterBar';
import { ViewSwitch } from './ViewSwitch';
import {
  hasAnyCondition,
  queryKeyOf,
  readView,
  resetFilters,
  storeView,
  toApiQuery,
} from './ticket-query';

// 13 5.5절 리스트(S-05). 50건씩 커서로 불러온다.

/** 메뉴로 새로 들어온 경우에만 마지막으로 본 보기(칸반)를 연다. 뒤로 가기·보기 전환은 그대로 둔다. */
export function shouldOpenStoredBoard(
  navType: string,
  locationKey: string,
  state: unknown,
  stored: string,
): boolean {
  const kept = typeof state === 'object' && state !== null && 'keepView' in state;
  return stored === 'board' && !kept && (navType === 'PUSH' || locationKey === 'default');
}

export function TicketListPage(): ReactNode {
  const { client } = useSession();
  const scope = useProjectScope();
  const [params, setParams] = useSearchParams();
  const now = useNow();
  const location = useLocation();
  const navType = useNavigationType();
  const redirect = shouldOpenStoredBoard(navType, location.key, location.state, readView());
  useEffect(() => {
    if (!redirect) storeView('list');
  }, [redirect]);

  const query = toApiQuery(params, { projectId: scope.project?.id ?? null });
  const waitingScope = scope.slug !== null && scope.project === null;
  const q = useInfiniteQuery({
    queryKey: qk.ticketList(queryKeyOf(query)),
    enabled: !waitingScope && !redirect,
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) =>
      client.get<Page<TicketSummary>>('/tickets', { ...query, limit: 50, cursor: pageParam }),
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });

  if (redirect) {
    const base = scope.slug ? `/p/${encodeURIComponent(scope.slug)}` : '';
    const qs = params.toString();
    const to = `${base ? `${base}/board` : '/tickets/board'}${qs ? `?${qs}` : ''}`;
    return <Navigate to={to} replace state={{ keepView: true }} />;
  }
  const items = q.data?.pages.flatMap((p) => p.items) ?? [];
  const total = q.data?.pages[0]?.totalCount;
  const filtered = hasAnyCondition(params);
  const showProject = scope.slug === null;
  const projectName = (id: string): string => scope.projects.find((p) => p.id === id)?.name ?? '';
  const newPath = scope.slug ? `/p/${encodeURIComponent(scope.slug)}/tickets/new` : '/tickets/new';

  return (
    <section className="page ticket-list">
      <div className="page-head">
        <h1>{ko.nav.tickets}</h1>
        <ViewSwitch current="list" slug={scope.slug} params={params} />
        {total !== undefined ? <span className="muted">{ko.tickets.total(total)}</span> : null}
      </div>
      <FilterBar
        params={params}
        setParams={(p) => setParams(p, { replace: true })}
        scoped={scope.slug !== null}
        projects={scope.projects}
        showSort
      />
      {scope.unknown ? (
        <EmptyState message={ko.states.notFoundItem} />
      ) : q.isLoading || scope.loading ? (
        <Skeleton lines={5} onRetry={() => void q.refetch()} />
      ) : q.isError && items.length === 0 ? (
        <ErrorState error={q.error} onRetry={() => void q.refetch()} />
      ) : items.length === 0 ? (
        <EmptyState
          filtered={filtered}
          onResetFilter={() => setParams(resetFilters(params))}
          message={filtered ? undefined : ko.tickets.empty}
          action={
            filtered ? null : (
              <Link className="btn btn-primary" to={newPath}>
                {ko.tickets.createFirst}
              </Link>
            )
          }
        />
      ) : (
        <>
          {q.isError ? <ErrorState error={q.error} stale onRetry={() => void q.refetch()} /> : null}
          <table className="ticket-table">
            <thead>
              <tr>
                <th scope="col">{ko.tickets.columns.key}</th>
                <th scope="col">{ko.tickets.columns.type}</th>
                <th scope="col">{ko.tickets.columns.title}</th>
                <th scope="col">{ko.tickets.columns.status}</th>
                <th scope="col">{ko.tickets.columns.wait}</th>
                <th scope="col">{ko.tickets.columns.priority}</th>
                <th scope="col">{ko.tickets.columns.persona}</th>
                <th scope="col">{ko.tickets.columns.grade}</th>
                <th scope="col" className="col-opt">
                  {ko.tickets.columns.progress}
                </th>
                <th scope="col" className="col-opt">
                  {ko.tickets.columns.labels}
                </th>
                {showProject ? <th scope="col">{ko.tickets.columns.project}</th> : null}
                <th scope="col">{ko.tickets.columns.updated}</th>
              </tr>
            </thead>
            <tbody>
              {items.map((t) => (
                <tr key={t.id} data-ticket={t.key}>
                  <td data-label={ko.tickets.columns.key}>
                    <Link to={`/t/${encodeURIComponent(t.key)}`}>{t.key}</Link>
                  </td>
                  <td data-label={ko.tickets.columns.type}>
                    <TypeIcon type={t.type} />
                  </td>
                  <td data-label={ko.tickets.columns.title} className="cell-title">
                    <Link to={`/t/${encodeURIComponent(t.key)}`}>{t.title}</Link>
                  </td>
                  <td data-label={ko.tickets.columns.status}>
                    <span className="badge-group">
                      <span>{STATUS_LABELS[t.status]}</span>
                    </span>
                    <BlockedLine blockedBy={t.blockedBy} />
                  </td>
                  <td data-label={ko.tickets.columns.wait}>
                    {t.waitingFor === 'answer' || t.waitingFor === 'approval' ? (
                      <WaitBadge kind={t.waitingFor} />
                    ) : t.waitingFor === 'none' ? (
                      ko.tickets.none
                    ) : (
                      waitLabel(t)
                    )}
                  </td>
                  <td data-label={ko.tickets.columns.priority}>
                    <PriorityIcon priority={t.priority} />
                  </td>
                  <td data-label={ko.tickets.columns.persona}>
                    <PersonaOf ticket={t} />
                  </td>
                  <td data-label={ko.tickets.columns.grade}>
                    {t.grade ? <GradeBadge grade={t.grade} /> : null}
                  </td>
                  <td data-label={ko.tickets.columns.progress} className="col-opt">
                    {t.progress ? `${t.progress.done}/${t.progress.total}` : ko.tickets.none}
                  </td>
                  <td data-label={ko.tickets.columns.labels} className="col-opt">
                    {t.labels.join(', ')}
                  </td>
                  {showProject ? (
                    <td data-label={ko.tickets.columns.project}>{projectName(t.projectId)}</td>
                  ) : null}
                  <td data-label={ko.tickets.columns.updated}>
                    <TimeText at={t.updatedAt} now={now} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {q.hasNextPage ? (
            <button
              type="button"
              className="btn btn-block"
              disabled={q.isFetchingNextPage}
              onClick={() => void q.fetchNextPage()}
            >
              {ko.tickets.loadMore}
            </button>
          ) : null}
        </>
      )}
    </section>
  );
}
