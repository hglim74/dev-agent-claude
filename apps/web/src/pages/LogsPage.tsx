import { useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router';
import { useInfiniteQuery } from '@tanstack/react-query';
import { COMMAND_KINDS, RUN_STATUSES } from '@devserver/shared';
import type {
  AuditLogRecord,
  CommandRunRecord,
  DeliveryRecord,
  Page,
  RunRecord,
  TicketSummary,
} from '../api/types';
import { useSession } from '../auth/session';
import { EmptyState, ErrorState, Skeleton } from '../components/states';
import { ko } from '../messages/ko';
import { TimeText, useNow, useProjectScope } from './common';
import { formatDuration } from './run-log-model';
import { formatDateTime } from '../lib/time';

// 13 5.16절 로그(S-19 프로젝트 로그, S-20 감사·발송 로그).

const l = ko.logs;
const DAY = 86_400_000;
const PERIODS = { all: 0, day: DAY, week: 7 * DAY, month: 30 * DAY } as const;
type PeriodKey = keyof typeof PERIODS;
type Tab = 'run' | 'command' | 'failed';

function periodFrom(key: PeriodKey, now: number): number | undefined {
  const span = PERIODS[key];
  // 5분 단위로 맞춰 렌더마다 질의 키가 바뀌지 않게 한다.
  return span === 0 ? undefined : Math.floor((now - span) / 300_000) * 300_000;
}

function pickPeriod(v: string | null): PeriodKey {
  return v === 'day' || v === 'week' || v === 'month' ? v : 'all';
}

function useSet(params: URLSearchParams, setParams: (p: URLSearchParams) => void) {
  return (k: string, v: string | null): void => {
    const next = new URLSearchParams(params);
    if (v === null || v === '') next.delete(k);
    else next.set(k, v);
    setParams(next);
  };
}

function PeriodSelect(props: { value: PeriodKey; onChange: (v: PeriodKey) => void }): ReactNode {
  return (
    <label className="inline-field">
      <span>{l.period}</span>
      <select value={props.value} onChange={(e) => props.onChange(e.target.value as PeriodKey)}>
        {(Object.keys(PERIODS) as PeriodKey[]).map((k) => (
          <option key={k} value={k}>
            {l.periods[k]}
          </option>
        ))}
      </select>
    </label>
  );
}

export function LoadMore(props: {
  hasNext: boolean;
  fetching: boolean;
  onMore: () => void;
}): ReactNode {
  if (!props.hasNext) return null;
  return (
    <button type="button" className="btn" disabled={props.fetching} onClick={props.onMore}>
      {l.loadMore}
    </button>
  );
}

/** 14 3.5절: 실패한 run·명령에서 `issue` 티켓 생성 화면을 채워 연다. */
export function incidentLink(
  slug: string,
  f: {
    ticketKey: string | null;
    at: number;
    runId?: string;
    commandRunId?: string;
    exitCode: number | null;
    summary: string | null;
  },
): string {
  const cause = (f.summary ?? '').split('\n')[0]!.slice(0, 60);
  const title = `[장애] ${cause || f.ticketKey || '실행 실패'}`.slice(0, 80);
  const lines = [
    `- 발생 시각: ${formatDateTime(f.at)}`,
    f.ticketKey ? `- 원본 티켓: ${f.ticketKey}` : '',
    f.runId ? `- runId: ${f.runId}` : '',
    f.commandRunId ? `- commandRunId: ${f.commandRunId}` : '',
    `- 종료 코드: ${f.exitCode ?? '—'}`,
    f.summary ? `- 실패 요약: ${f.summary.slice(0, 500)}` : '',
  ].filter(Boolean);
  const q = new URLSearchParams({ type: 'issue', title, description: lines.join('\n') });
  return `/p/${encodeURIComponent(slug)}/tickets/new?${q.toString()}`;
}

function RunTable(props: {
  slug: string;
  projectId: string;
  status: string | null;
  period: PeriodKey;
}): ReactNode {
  const { client } = useSession();
  const now = useNow(300_000);
  const from = periodFrom(props.period, now);
  const q = useInfiniteQuery({
    queryKey: ['run', 'list', props.projectId, props.status ?? '', props.period, from ?? 0],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) =>
      client.get<Page<RunRecord>>('/runs', {
        projectId: props.projectId,
        status: props.status,
        from,
        limit: 50,
        cursor: pageParam,
      }),
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
  const items = q.data?.pages.flatMap((p) => p.items) ?? [];
  if (q.isLoading) return <Skeleton lines={5} onRetry={() => void q.refetch()} />;
  if (q.isError && items.length === 0)
    return <ErrorState error={q.error} onRetry={() => void q.refetch()} />;
  if (items.length === 0) return <EmptyState message={l.empty} />;
  return (
    <>
      {q.isError ? <ErrorState error={q.error} stale onRetry={() => void q.refetch()} /> : null}
      <table className="ticket-table log-table">
        <thead>
          <tr>
            <th scope="col">{l.cols.at}</th>
            <th scope="col">{l.cols.ticket}</th>
            <th scope="col">{l.cols.kind}</th>
            <th scope="col">{l.cols.result}</th>
            <th scope="col">{l.cols.duration}</th>
            <th scope="col" className="col-opt">
              {l.cols.turns}
            </th>
            <th scope="col" className="col-opt">
              {l.cols.cost}
            </th>
            <th scope="col">{l.cols.summary}</th>
            <th scope="col">{l.cols.log}</th>
          </tr>
        </thead>
        <tbody>
          {items.map((r) => (
            <tr key={r.id}>
              <td>
                <TimeText at={r.startedAt} now={now} />
              </td>
              <td>
                <Link to={`/t/${encodeURIComponent(r.ticketKey ?? r.ticketId)}`}>
                  {r.ticketKey ?? r.ticketId}
                </Link>
              </td>
              <td>run #{r.attemptNo}</td>
              <td>
                <span className={`badge run-status run-${r.status}`}>
                  {ko.runLog.status[r.status] ?? r.status}
                </span>
              </td>
              <td>{r.endedAt ? formatDuration(r.endedAt - r.startedAt) : '—'}</td>
              <td className="col-opt">{r.turns ?? '—'}</td>
              <td className="col-opt">{r.costUsd != null ? `$${r.costUsd.toFixed(2)}` : '—'}</td>
              <td>
                {r.failureSummary ?? ''}
                {r.status === 'failed' ? (
                  <>
                    {' '}
                    <Link
                      className="btn btn-small"
                      title={ko.logs.createIncidentHint}
                      to={incidentLink(props.slug, {
                        ticketKey: r.ticketKey ?? null,
                        at: r.startedAt,
                        runId: r.id,
                        exitCode: r.exitCode,
                        summary: r.failureSummary,
                      })}
                    >
                      {l.createIncident}
                    </Link>
                  </>
                ) : null}
              </td>
              <td>
                <Link to={`/runs/${encodeURIComponent(r.id)}`}>{l.viewLog}</Link>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="muted">{l.expiredNote}</p>
      <LoadMore
        hasNext={!!q.hasNextPage}
        fetching={q.isFetchingNextPage}
        onMore={() => void q.fetchNextPage()}
      />
    </>
  );
}

function CommandTable(props: {
  slug: string;
  ticket: string | null;
  kind: string | null;
  onPick: (key: string) => void;
}): ReactNode {
  const { client } = useSession();
  const now = useNow(300_000);
  const [draft, setDraft] = useState(props.ticket ?? '');
  const q = useInfiniteQuery({
    queryKey: ['command', 'list', props.ticket ?? '', props.kind ?? ''],
    enabled: !!props.ticket,
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) =>
      client.get<Page<CommandRunRecord>>('/command-runs', {
        ticketId: props.ticket,
        kind: props.kind,
        limit: 50,
        cursor: pageParam,
      }),
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
  const submit = (e: FormEvent): void => {
    e.preventDefault();
    const v = draft.trim();
    if (v) props.onPick(v);
  };
  const items = q.data?.pages.flatMap((p) => p.items) ?? [];
  return (
    <>
      <form className="log-filters" onSubmit={submit}>
        <label className="inline-field">
          <span>{l.pickTicket}</span>
          <input
            type="search"
            value={draft}
            placeholder="SHOP-12"
            onChange={(e) => setDraft(e.target.value)}
          />
        </label>
        <button type="submit" className="btn">
          {l.pickTicketGo}
        </button>
      </form>
      {!props.ticket ? (
        <EmptyState message={l.pickTicketHint} />
      ) : q.isLoading ? (
        <Skeleton lines={4} onRetry={() => void q.refetch()} />
      ) : q.isError && items.length === 0 ? (
        <ErrorState error={q.error} onRetry={() => void q.refetch()} />
      ) : items.length === 0 ? (
        <EmptyState message={l.empty} />
      ) : (
        <>
          <table className="ticket-table log-table">
            <thead>
              <tr>
                <th scope="col">{l.cols.at}</th>
                <th scope="col">{l.cols.kind}</th>
                <th scope="col">{ko.runLog.commands}</th>
                <th scope="col">{l.cols.result}</th>
                <th scope="col">{l.cols.duration}</th>
                <th scope="col">{l.cols.log}</th>
              </tr>
            </thead>
            <tbody>
              {items.map((c) => (
                <tr key={c.id}>
                  <td>
                    <TimeText at={c.startedAt} now={now} />
                  </td>
                  <td>{l.commandKinds[c.kind] ?? c.kind}</td>
                  <td>
                    <code>{c.command}</code>
                  </td>
                  <td>
                    <span className={`badge run-status run-${c.status}`}>
                      {ko.runLog.status[c.status] ?? c.status}
                      {c.exitCode !== null ? ` (${c.exitCode})` : ''}
                    </span>
                    {c.status === 'failed' ? (
                      <>
                        {' '}
                        <Link
                          className="btn btn-small"
                          title={ko.logs.createIncidentHint}
                          to={incidentLink(props.slug, {
                            ticketKey: props.ticket,
                            at: c.startedAt,
                            commandRunId: c.id,
                            exitCode: c.exitCode,
                            summary: c.command,
                          })}
                        >
                          {l.createIncident}
                        </Link>
                      </>
                    ) : null}
                  </td>
                  <td>{c.endedAt ? formatDuration(c.endedAt - c.startedAt) : '—'}</td>
                  <td>
                    <Link to={`/command-runs/${encodeURIComponent(c.id)}`}>{l.viewLog}</Link>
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
      )}
    </>
  );
}

function FailedTickets(props: { projectId: string }): ReactNode {
  const { client } = useSession();
  const now = useNow();
  const q = useInfiniteQuery({
    queryKey: ['tickets', 'list', 'failed-logs', props.projectId],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) =>
      client.get<Page<TicketSummary>>('/tickets', {
        projectId: props.projectId,
        waitingFor: ['action'],
        limit: 50,
        cursor: pageParam,
      }),
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
  const items = q.data?.pages.flatMap((p) => p.items) ?? [];
  if (q.isLoading) return <Skeleton lines={4} onRetry={() => void q.refetch()} />;
  if (q.isError && items.length === 0)
    return <ErrorState error={q.error} onRetry={() => void q.refetch()} />;
  if (items.length === 0) return <EmptyState message={l.empty} />;
  return (
    <>
      <ul className="plain failed-list">
        {items.map((t) => (
          <li key={t.id}>
            <Link to={`/t/${encodeURIComponent(t.key)}`}>
              <strong>{t.key}</strong> {t.title}
            </Link>{' '}
            <span className="muted">
              {t.holdReason ?? ''} · <TimeText at={t.updatedAt} now={now} />
            </span>{' '}
            <a
              className="btn btn-small"
              href={client.url(`/tickets/${encodeURIComponent(t.key)}/diagnostics`)}
              download
            >
              {l.diagnostics}
            </a>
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
}

export function ProjectLogsPage(): ReactNode {
  const scope = useProjectScope();
  const [params, setParams] = useSearchParams();
  const set = useSet(params, (p) => setParams(p, { replace: true }));
  const tabParam = params.get('tab');
  const tab: Tab = tabParam === 'command' || tabParam === 'failed' ? tabParam : 'run';
  const period = pickPeriod(params.get('period'));
  const status = params.get('status');
  const kind = params.get('kind');

  let body: ReactNode;
  if (scope.unknown) body = <EmptyState message={ko.states.notFoundItem} />;
  else if (scope.loading || !scope.project) body = <Skeleton lines={4} />;
  else if (tab === 'run')
    body = (
      <RunTable
        slug={scope.project.slug}
        projectId={scope.project.id}
        status={status}
        period={period}
      />
    );
  else if (tab === 'command')
    body = (
      <CommandTable
        slug={scope.project.slug}
        ticket={params.get('ticket')}
        kind={kind}
        onPick={(k) => set('ticket', k)}
      />
    );
  else body = <FailedTickets projectId={scope.project.id} />;

  return (
    <section className="page logs">
      <div className="page-head">
        <h1>{l.projectTitle}</h1>
      </div>
      <div role="tablist" className="tabs" aria-label={l.projectTitle}>
        {(['run', 'command', 'failed'] as Tab[]).map((t) => (
          <button
            key={t}
            type="button"
            role="tab"
            aria-selected={tab === t}
            className={`btn${tab === t ? ' btn-primary' : ''}`}
            onClick={() => set('tab', t === 'run' ? null : t)}
          >
            {l.tabs[t]}
          </button>
        ))}
      </div>
      {tab === 'run' ? (
        <div className="log-filters">
          <label className="inline-field">
            <span>{l.status}</span>
            <select value={status ?? ''} onChange={(e) => set('status', e.target.value)}>
              <option value="">{l.anyStatus}</option>
              {RUN_STATUSES.map((s) => (
                <option key={s} value={s}>
                  {ko.runLog.status[s] ?? s}
                </option>
              ))}
            </select>
          </label>
          <PeriodSelect value={period} onChange={(v) => set('period', v === 'all' ? null : v)} />
        </div>
      ) : null}
      {tab === 'command' ? (
        <div className="log-filters">
          <label className="inline-field">
            <span>{l.cols.kind}</span>
            <select value={kind ?? ''} onChange={(e) => set('kind', e.target.value)}>
              <option value="">{l.kindAll}</option>
              {COMMAND_KINDS.map((k) => (
                <option key={k} value={k}>
                  {l.commandKinds[k] ?? k}
                </option>
              ))}
            </select>
          </label>
        </div>
      ) : null}
      {body}
    </section>
  );
}

function JsonCell(props: { value: unknown }): ReactNode {
  return props.value === null || props.value === undefined ? (
    <span className="muted">—</span>
  ) : (
    <pre className="json-view">{JSON.stringify(props.value, null, 2)}</pre>
  );
}

export function AuditLogPage(): ReactNode {
  const { client } = useSession();
  const now = useNow(300_000);
  const [params, setParams] = useSearchParams();
  const set = useSet(params, (p) => setParams(p, { replace: true }));
  const period = pickPeriod(params.get('period'));
  const action = params.get('action');
  const targetType = params.get('targetType');
  const result = params.get('result');
  const from = periodFrom(period, now);
  const filtered = !!(action || targetType || result || period !== 'all');
  const q = useInfiniteQuery({
    queryKey: ['audit', 'list', action ?? '', targetType ?? '', result ?? '', period, from ?? 0],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) =>
      client.get<Page<AuditLogRecord>>('/audit-logs', {
        action,
        targetType,
        result,
        from,
        limit: 50,
        cursor: pageParam,
      }),
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
  const items = q.data?.pages.flatMap((p) => p.items) ?? [];
  const reset = (): void => setParams(new URLSearchParams(), { replace: true });

  return (
    <section className="page logs">
      <div className="page-head">
        <h1>{l.auditTitle}</h1>
        <Link className="btn" to="/logs/notifications">
          {l.deliveriesTitle}
        </Link>
      </div>
      <div className="log-filters">
        <PeriodSelect value={period} onChange={(v) => set('period', v === 'all' ? null : v)} />
        <label className="inline-field">
          <span>{l.auditFilters.action}</span>
          <input
            type="search"
            defaultValue={action ?? ''}
            onKeyDown={(e) => {
              if (e.key === 'Enter') set('action', e.currentTarget.value.trim());
            }}
            onBlur={(e) => set('action', e.currentTarget.value.trim())}
          />
        </label>
        <label className="inline-field">
          <span>{l.auditFilters.targetType}</span>
          <input
            type="search"
            defaultValue={targetType ?? ''}
            onKeyDown={(e) => {
              if (e.key === 'Enter') set('targetType', e.currentTarget.value.trim());
            }}
            onBlur={(e) => set('targetType', e.currentTarget.value.trim())}
          />
        </label>
        <label className="inline-field">
          <span>{l.auditFilters.result}</span>
          <select value={result ?? ''} onChange={(e) => set('result', e.target.value)}>
            <option value="">{l.auditFilters.any}</option>
            {Object.entries(l.auditResults).map(([k, v]) => (
              <option key={k} value={k}>
                {v}
              </option>
            ))}
          </select>
        </label>
      </div>
      {q.isLoading ? (
        <Skeleton lines={5} onRetry={() => void q.refetch()} />
      ) : q.isError && items.length === 0 ? (
        <ErrorState error={q.error} onRetry={() => void q.refetch()} />
      ) : items.length === 0 ? (
        <EmptyState
          filtered={filtered}
          onResetFilter={reset}
          message={filtered ? undefined : l.empty}
        />
      ) : (
        <>
          {q.isError ? <ErrorState error={q.error} stale onRetry={() => void q.refetch()} /> : null}
          <table className="ticket-table log-table">
            <thead>
              <tr>
                <th scope="col">{l.cols.at}</th>
                <th scope="col">{l.audit.actor}</th>
                <th scope="col">{l.audit.action}</th>
                <th scope="col">{l.audit.target}</th>
                <th scope="col">{l.audit.result}</th>
                <th scope="col" className="col-opt">
                  {l.audit.ip}
                </th>
                <th scope="col">{l.audit.diff}</th>
              </tr>
            </thead>
            <tbody>
              {items.map((a) => (
                <tr key={a.id}>
                  <td>
                    <TimeText at={a.createdAt} now={now} />
                  </td>
                  <td>{a.actorId ?? a.actorType}</td>
                  <td>
                    <code>{a.action}</code>
                  </td>
                  <td>
                    {a.targetType ?? ''} {a.targetId ?? ''}
                  </td>
                  <td>{l.auditResults[a.result] ?? a.result}</td>
                  <td className="col-opt">{a.ip ?? '—'}</td>
                  <td>
                    {a.before !== null || a.after !== null ? (
                      <details>
                        <summary>{l.audit.diff}</summary>
                        <p className="muted">{l.audit.before}</p>
                        <JsonCell value={a.before} />
                        <p className="muted">{l.audit.after}</p>
                        <JsonCell value={a.after} />
                      </details>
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
      )}
    </section>
  );
}

export function DeliveryLogPage(): ReactNode {
  const { client } = useSession();
  const now = useNow();
  const q = useInfiniteQuery({
    queryKey: ['notifications', 'deliveries', 'failed'],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) =>
      client.get<Page<DeliveryRecord>>('/notification-deliveries', {
        state: 'failed',
        limit: 50,
        cursor: pageParam,
      }),
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
  const items = q.data?.pages.flatMap((p) => p.items) ?? [];
  return (
    <section className="page logs">
      <div className="page-head">
        <h1>{l.deliveriesTitle}</h1>
        <Link className="btn" to="/logs/audit">
          {l.auditTitle}
        </Link>
      </div>
      <p className="muted">{l.deliveryNote}</p>
      {q.isLoading ? (
        <Skeleton lines={4} onRetry={() => void q.refetch()} />
      ) : q.isError && items.length === 0 ? (
        <ErrorState error={q.error} onRetry={() => void q.refetch()} />
      ) : items.length === 0 ? (
        <EmptyState message={l.empty} />
      ) : (
        <>
          <table className="ticket-table log-table">
            <thead>
              <tr>
                <th scope="col">{l.deliveries.sentAt}</th>
                <th scope="col">{l.deliveries.channel}</th>
                <th scope="col">{l.deliveries.state}</th>
                <th scope="col">{l.deliveries.attempts}</th>
                <th scope="col">{l.deliveries.error}</th>
              </tr>
            </thead>
            <tbody>
              {items.map((r) => (
                <tr key={r.id}>
                  <td>{r.sentAt ? <TimeText at={r.sentAt} now={now} /> : '—'}</td>
                  <td>{r.channel}</td>
                  <td>{r.state}</td>
                  <td>{r.attemptCount}</td>
                  <td>{r.lastError ?? ''}</td>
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
      )}
    </section>
  );
}
