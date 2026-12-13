import type { ReactNode } from 'react';
import { Link } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { KANBAN_COLUMNS, PRIORITIES, personaLabel } from '@devserver/shared';
import { qk } from '../api/query-keys';
import type { DashboardData, ProjectDetail, SystemStatus } from '../api/types';
import { useSession } from '../auth/session';
import { StatusBadge } from '../components/badges';
import { EmptyState, ErrorState, Skeleton } from '../components/states';
import { formatClock } from '../lib/time';
import { ko } from '../messages/ko';
import { TimeText, useIsNarrow, useNow, useProjectScope } from './common';

// 13 5.2절 대시보드(S-02). 지표를 누르면 해당 화면으로 간다. 값이 null이면 "—"다.

const d = ko.dashboard;

export function formatBytes(n: number): string {
  if (n >= 1e9) return `${(n / 1e9).toFixed(0)}GB`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(0)}MB`;
  return `${n}B`;
}

/** 대기열 사유별 수 → "선행 대기 2 · 실행 순서 1" */
export function queueReasonText(by: Record<string, number>): string {
  return Object.entries(by)
    .filter(([, n]) => n > 0)
    .map(([k, n]) =>
      d.queueReason((ko.blockedBy as Record<string, string>)[k] ?? d.queueUnknown, n),
    )
    .join(' · ');
}

function Tile(props: {
  to: string;
  label: string;
  value: string;
  note?: string | undefined;
  tone?: 'warn' | undefined;
}): ReactNode {
  return (
    <Link to={props.to} className={`tile${props.tone ? ` tile-${props.tone}` : ''}`}>
      <span className="tile-label">{props.label}</span>
      <span className="tile-value">{props.value}</span>
      {props.note ? <span className="tile-note muted">{props.note}</span> : null}
    </Link>
  );
}

function Bars(props: {
  rows: { id: string; label: string; count: number; to: string }[];
}): ReactNode {
  const max = Math.max(1, ...props.rows.map((r) => r.count));
  return (
    <ul className="bars plain">
      {props.rows.map((r) => (
        <li key={r.id}>
          <Link to={r.to}>
            <span className="bar-label">{r.label}</span>
            <span className="bar-track" aria-hidden="true">
              <span className="bar-fill" style={{ width: `${(r.count / max) * 100}%` }} />
            </span>
            <span className="bar-count">{r.count}</span>
          </Link>
        </li>
      ))}
    </ul>
  );
}

function Fold(props: { title: string; narrow: boolean; children: ReactNode }): ReactNode {
  return (
    <details className="fold" key={String(props.narrow)} open={props.narrow ? undefined : true}>
      <summary>{props.title}</summary>
      {props.children}
    </details>
  );
}

export function DashboardPage(): ReactNode {
  const { client } = useSession();
  const scope = useProjectScope();
  const now = useNow();
  const narrow = useIsNarrow();
  const projectId = scope.project?.id ?? null;
  const scoped = scope.slug !== null;
  const waitingScope = scoped && scope.project === null;

  const q = useQuery({
    queryKey: ['dashboard', projectId ?? 'all'],
    enabled: !waitingScope,
    queryFn: () => client.get<DashboardData>('/dashboard', { projectId }),
  });
  const system = useQuery({
    queryKey: qk.systemStatus,
    queryFn: () => client.get<SystemStatus>('/system/status'),
  });
  const detail = useQuery({
    queryKey: ['project', 'detail', scope.slug ?? ''],
    enabled: scoped && !waitingScope,
    queryFn: () => client.get<ProjectDetail>(`/projects/${encodeURIComponent(scope.slug!)}`),
  });

  if (scope.unknown) return <EmptyState message={ko.states.notFoundItem} />;
  if (!scoped && !scope.loading && scope.projects.length === 0 && !q.isLoading) {
    return (
      <section className="page dashboard">
        <div className="page-head">
          <h1>{d.titleAll}</h1>
        </div>
        <EmptyState
          message={d.emptyProjects}
          action={
            <div className="form-actions">
              <Link className="btn btn-primary" to="/projects/new">
                {d.createProject}
              </Link>
              <Link className="btn" to="/projects/import">
                {d.importProject}
              </Link>
            </div>
          }
        />
      </section>
    );
  }

  const data = q.data;
  const base = scope.slug ? `/p/${encodeURIComponent(scope.slug)}` : '';
  const ticketsPath = `${base}/tickets`;
  const sys = system.data;
  const check = detail.data?.checkResult ?? null;
  const archived = detail.data?.status === 'archived' || scope.project?.status === 'archived';

  let body: ReactNode;
  if (q.isLoading || waitingScope) {
    body = <Skeleton lines={6} onRetry={() => void q.refetch()} />;
  } else if (q.isError && !data) {
    body = <ErrorState error={q.error} onRetry={() => void q.refetch()} />;
  } else if (data) {
    const longest = data.waiting.longestSinceAt;
    const minutes = (at: number): number => Math.max(0, Math.floor((now - at) / 60_000));
    const res = data.resources;
    const heal = data.selfHeal;
    const healOpen = heal ? Object.values(heal.openByGrade).reduce((a, b) => a + b, 0) : 0;
    const gradeText = heal
      ? Object.entries(heal.openByGrade)
          .filter(([, n]) => n > 0)
          .map(([g, n]) => `${d.grades[g] ?? g} ${n}`)
          .join(' · ')
      : '';
    body = (
      <>
        {q.isError ? <ErrorState error={q.error} stale onRetry={() => void q.refetch()} /> : null}
        <div className="tiles">
          <Tile
            to="/inbox"
            label={d.tileWaiting}
            value={String(data.waiting.count)}
            note={longest !== null ? d.longest(d.elapsed(minutes(longest))) : undefined}
          />
          <Tile
            to="/system/resources"
            label={d.tileAi}
            value={`${data.slots.ai.running}/${data.slots.ai.max}`}
            note={sys?.aiBlocked ? d.aiBlocked : undefined}
            tone={sys?.aiBlocked ? 'warn' : undefined}
          />
          <Tile
            to="/system/resources"
            label={d.tileBuild}
            value={`${data.slots.build.running}/${data.slots.build.max}`}
          />
          <Tile
            to={`${ticketsPath}?quick=open`}
            label={d.tileQueue}
            value={String(data.queued)}
            note={queueReasonText(data.queuedByReason) || undefined}
          />
          <Tile
            to="/system"
            label={d.tileLimit}
            value={data.limit ? d.limitUntil(formatClock(data.limit.resumeAt, now)) : d.dash}
            tone={data.limit ? 'warn' : undefined}
          />
          <Tile
            to="/system/resources"
            label={d.tilePaused}
            value={String(data.resourcePaused.length)}
            tone={data.resourcePaused.length > 0 ? 'warn' : undefined}
          />
          {res ? (
            <>
              <Tile
                to="/system/resources"
                label={d.tileMemory}
                value={res.availableGiB !== null ? `${res.availableGiB.toFixed(1)}GiB` : d.dash}
              />
              <Tile
                to="/system/resources"
                label={d.tileLoad}
                value={res.load !== null ? res.load.toFixed(2) : d.dash}
              />
              <Tile
                to="/system/cleanup"
                label={d.tileDisk}
                value={res.diskFreeGb !== null ? `${res.diskFreeGb}GB` : d.dash}
                tone={res.diskBlocked ? 'warn' : undefined}
              />
            </>
          ) : null}
          {data.cleanupCandidates ? (
            <Tile
              to="/system/cleanup"
              label={d.tileCleanup}
              value={d.cleanupValue(
                data.cleanupCandidates.count,
                formatBytes(data.cleanupCandidates.totalBytes),
              )}
            />
          ) : null}
          {heal ? (
            <Tile
              to="/incidents"
              label={d.tileHeal}
              value={String(healOpen)}
              note={
                [gradeText, heal.approvalWaiting > 0 ? d.healApproval(heal.approvalWaiting) : '']
                  .filter(Boolean)
                  .join(' · ') || undefined
              }
            />
          ) : null}
        </div>

        <div className="dash-grid">
          <Fold title={`${d.byStatus} · ${d.byPriority}`} narrow={narrow}>
            <h2>{d.byStatus}</h2>
            <Bars
              rows={KANBAN_COLUMNS.map((c) => ({
                id: c.id,
                label: c.label,
                count: data.byColumn[c.id] ?? 0,
                to: `${ticketsPath}?${c.statuses.map((s) => `status=${s}`).join('&')}`,
              }))}
            />
            <h2>{d.byPriority}</h2>
            <Bars
              rows={PRIORITIES.map((p) => ({
                id: p,
                label: d.priorities[p] ?? p,
                count: data.openByPriority[p] ?? 0,
                to: `${ticketsPath}?priority=${p}`,
              }))}
            />
          </Fold>

          <section className="dash-running" aria-label={d.running}>
            <h2>{d.running}</h2>
            {data.running.length === 0 ? (
              <p className="muted">{d.runningEmpty}</p>
            ) : (
              <ul className="plain">
                {data.running.map((r) => (
                  <li key={r.runId}>
                    <Link to={`/t/${encodeURIComponent(r.ticketKey)}`}>{r.ticketKey}</Link> ●{' '}
                    {r.persona ? personaLabel(r.persona) : ''}{' '}
                    <span className="muted">{d.elapsed(minutes(r.startedAt))}</span>{' '}
                    <Link className="btn" to={`/runs/${encodeURIComponent(r.runId)}`}>
                      {d.runLog}
                    </Link>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <Fold title={d.collapsedStats} narrow={narrow}>
            <p>{d.throughput(data.throughput.days7, data.throughput.days30)}</p>
            <p>
              {d.leadTime(
                data.avgLeadTimeMs !== null ? (data.avgLeadTimeMs / 86_400_000).toFixed(1) : d.dash,
              )}
              {' · '}
              {data.runSuccessRate7d !== null
                ? d.successRate(Math.round(data.runSuccessRate7d * 100))
                : d.successRateNone}
            </p>
            <p>
              {d.cost} {data.costUsd30d !== null ? `$${data.costUsd30d.toFixed(2)}` : d.dash}
            </p>
          </Fold>

          <section className="dash-failed" aria-label={d.failed}>
            <h2>{d.failed}</h2>
            {data.failed.length === 0 ? (
              <p className="muted">{d.failedEmpty}</p>
            ) : (
              <ul className="plain">
                {data.failed.map((t) => (
                  <li key={t.id}>
                    <strong>{t.key}</strong> {t.title} <StatusBadge ticket={t} />{' '}
                    <Link className="btn" to={`/t/${encodeURIComponent(t.key)}`}>
                      {d.open}
                    </Link>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </div>

        {data.projects ? (
          <section aria-label={d.projects} className="dash-projects">
            <h2>{d.projects}</h2>
            <table className="ticket-table project-table">
              <thead>
                <tr>
                  <th scope="col">{d.projectCols.name}</th>
                  <th scope="col">{d.projectCols.open}</th>
                  <th scope="col">{d.projectCols.waiting}</th>
                  <th scope="col">{d.projectCols.running}</th>
                  <th scope="col">{d.projectCols.activity}</th>
                </tr>
              </thead>
              <tbody>
                {data.projects.map((p) => (
                  <tr key={p.id}>
                    <td>
                      <Link to={`/p/${encodeURIComponent(p.slug)}`}>{p.name}</Link>
                    </td>
                    <td>{p.openTicketCount}</td>
                    <td>{p.waitingCount}</td>
                    <td>{p.runningCount}</td>
                    <td>
                      <TimeText at={p.lastActivityAt} now={now} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
        ) : null}

        <section aria-label={d.recent} className="dash-recent">
          <h2>{d.recent}</h2>
          {data.recentComments.length === 0 ? (
            <p className="muted">{d.recentEmpty}</p>
          ) : (
            <ul className="plain">
              {data.recentComments.map((c) => (
                <li key={c.id}>
                  <TimeText at={c.createdAt} now={now} /> · {c.body.slice(0, 120)}
                </li>
              ))}
            </ul>
          )}
        </section>
      </>
    );
  }

  return (
    <section className="page dashboard">
      <div className="page-head">
        <h1>{scope.project ? d.title(scope.project.name) : d.titleAll}</h1>
      </div>
      {archived ? (
        <p className="banner banner-info" role="status">
          {d.archived}
        </p>
      ) : null}
      {scoped && check && !check.ok ? (
        <div className="banner banner-warn" role="alert">
          <strong>{d.folderCheckFailed}</strong>
          <ul>
            {check.warnings.map((w) => (
              <li key={w}>{w}</li>
            ))}
          </ul>
        </div>
      ) : null}
      {scoped && detail.data && !detail.data.remoteConnected ? (
        <p className="muted">{d.remoteMissing}</p>
      ) : null}
      {body}
    </section>
  );
}
