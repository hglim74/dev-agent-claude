import { useState } from 'react';
import type { ReactNode } from 'react';
import { Link, useParams } from 'react-router';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { STATUS_LABELS, SUBTASK_PERSONAS, isTerminalStatus, personaLabel } from '@devserver/shared';
import type { TicketAction } from '@devserver/shared';
import { isApiError } from '../api/errors';
import { qk } from '../api/query-keys';
import type { Page, Ticket, TicketSummary } from '../api/types';
import { useSession } from '../auth/session';
import {
  ApplyStateBadge,
  GradeBadge,
  PersonaBadge,
  PriorityIcon,
  StatusBadge,
  TypeIcon,
  blockedByText,
} from '../components/badges';
import { ConflictNotice } from '../components/ConflictNotice';
import { EmptyState, ErrorState, Skeleton } from '../components/states';
import { useToast } from '../components/Toast';
import { formatDateTime } from '../lib/time';
import { ko } from '../messages/ko';
import { CancelFlow } from './CancelFlow';
import { RevertButton } from './RevertFlow';
import { TimeText, useNow, useProjectScope } from './common';
import { HOLD_BUTTONS, resourceDetailText, stagesOf } from './ticket-detail-model';
import { TimelinePanel } from './Timeline';

// 13 5.7절 티켓 상세(S-07). 버튼은 서버가 정한다: `allowedActions`에 있는 것만 활성화한다(4절 1항).

type Tab = 'comments' | 'plan' | 'runs' | 'commits' | 'docs' | 'history';
const TABS: Tab[] = ['comments', 'plan', 'runs', 'commits', 'docs', 'history'];

function useTicket(key: string) {
  const { client } = useSession();
  return useQuery({
    queryKey: qk.ticket(key),
    queryFn: () => client.get<Ticket>(`/tickets/${encodeURIComponent(key)}`),
  });
}

function StageStepper(props: { ticket: Ticket }): ReactNode {
  const stages = stagesOf(props.ticket.type, props.ticket.status);
  return (
    <ol className="stepper" aria-label={ko.ticketDetail.stages}>
      {stages.map((s) => (
        <li
          key={s.status}
          className={`step step-${s.state}`}
          aria-current={s.state === 'current' ? 'step' : undefined}
        >
          <span aria-hidden="true">
            {s.state === 'done' ? '✓' : s.state === 'current' ? '●' : '○'}
          </span>{' '}
          {STATUS_LABELS[s.status]}
        </li>
      ))}
    </ol>
  );
}

function HoldPanel(props: {
  ticket: Ticket;
  busy: boolean;
  run: (a: TicketAction) => void;
  releaseDependency: (id: string) => void;
}): ReactNode {
  const { ticket: t } = props;
  if (t.waitingFor !== 'action' || !t.holdReason) return null;
  const buttons = HOLD_BUTTONS[t.holdReason] ?? [];
  return (
    <div className="hold-panel notice notice-warn" role="status">
      <p>
        <strong>{ko.ticketDetail.hold[t.holdReason] ?? t.holdReason}</strong>
      </p>
      <div className="hold-buttons">
        {buttons.map((b, i) => {
          if (b.action) {
            const allowed = t.allowedActions.includes(b.action);
            return (
              <div key={`${b.action}-${i}`} className="hold-btn">
                <button
                  type="button"
                  className="btn"
                  disabled={!allowed || props.busy}
                  onClick={() => props.run(b.action!)}
                >
                  {ko.ticketDetail.action[b.action]}
                </button>
                {!allowed && b.action === 'resume' ? (
                  <p className="muted">{ko.ticketDetail.answerToResume}</p>
                ) : null}
              </div>
            );
          }
          if (b.special === 'answer')
            return (
              <a key="answer" className="btn" href="#composer-text">
                {ko.ticketDetail.answerButton}
              </a>
            );
          if (b.special === 'release_dependency') {
            const canceled = t.dependsOn.filter((d) => d.status === 'canceled');
            return (
              <div key="dep" className="hold-btn">
                {canceled.map((d) => (
                  <button
                    key={d.id}
                    type="button"
                    className="btn"
                    disabled={props.busy}
                    onClick={() => props.releaseDependency(d.key)}
                  >
                    {d.key} 의존 해제
                  </button>
                ))}
              </div>
            );
          }
          // 완료 알림은 릴리즈 화면(S-17)에서 처리한다.
          return (
            <Link key="manual" className="btn" to={`/t/${encodeURIComponent(t.key)}/release`}>
              완료 알림
            </Link>
          );
        })}
      </div>
    </div>
  );
}

function AsyncList<T>(props: {
  keyName: string;
  ticketKey: string;
  path: string;
  query?: Record<string, string>;
  render: (item: T, now: number) => ReactNode;
  empty: string;
}): ReactNode {
  const { client } = useSession();
  const now = useNow();
  const q = useQuery({
    queryKey: qk.ticketExtra(props.ticketKey, props.keyName),
    queryFn: () => client.get<Page<T> | { items: T[] }>(props.path, props.query),
  });
  if (q.isLoading) return <Skeleton lines={3} onRetry={() => void q.refetch()} />;
  if (q.isError) return <ErrorState error={q.error} onRetry={() => void q.refetch()} />;
  const items = q.data?.items ?? [];
  if (items.length === 0) return <EmptyState message={props.empty} />;
  return (
    <ul className="plain-list">
      {items.map((it, i) => (
        <li key={i}>{props.render(it, now)}</li>
      ))}
    </ul>
  );
}

interface RunRow {
  id: string;
  attemptNo: number;
  status: string;
  persona: string;
  turns: number | null;
  costUsd: number | null;
  startedAt: number;
  endedAt: number | null;
}
interface HistoryRow {
  id?: string;
  kind: string;
  event: string;
  fromValue: string | null;
  toValue: string | null;
  createdAt: number;
}
interface CommitRow {
  sha?: string;
  commitSha?: string;
  subject?: string;
  message?: string;
}
interface RevRow {
  commitSha: string;
  path: string;
  summary: string;
}

function TabPanel(props: { tab: Tab; ticket: Ticket }): ReactNode {
  const { ticket: t, tab } = props;
  const key = encodeURIComponent(t.key);
  if (tab === 'comments') return <TimelinePanel ticket={t} />;
  if (tab === 'plan')
    return (
      <AsyncList<TicketSummary>
        keyName="subtasks"
        ticketKey={t.key}
        path={`/tickets/${key}/subtasks`}
        empty={ko.ticketDetail.tabEmpty}
        render={(s) => (
          <>
            <Link to={`/t/${encodeURIComponent(s.key)}`}>{s.key}</Link> {s.title}{' '}
            {s.persona ? <PersonaBadge name={personaLabel(s.persona)} /> : null}{' '}
            <StatusBadge ticket={s} />
          </>
        )}
      />
    );
  if (tab === 'runs')
    return (
      <AsyncList<RunRow>
        keyName="runs"
        ticketKey={t.key}
        path="/runs"
        query={{ ticketId: t.key }}
        empty={ko.ticketDetail.runsEmpty}
        render={(r, now) => (
          <>
            {ko.ticketDetail.runAttempt} {r.attemptNo} · {r.status} ·{' '}
            {personaLabel(r.persona as never)} · <TimeText at={r.startedAt} now={now} />
            {r.turns !== null ? ` · ${r.turns}턴` : ''}{' '}
            <Link to={`/runs/${encodeURIComponent(r.id)}`}>{ko.ticketDetail.viewLog}</Link>
          </>
        )}
      />
    );
  if (tab === 'commits')
    return (
      <AsyncList<CommitRow>
        keyName="commits"
        ticketKey={t.key}
        path={`/tickets/${key}/commits`}
        empty={ko.ticketDetail.commitsEmpty}
        render={(c) => (
          <>
            <code>{(c.sha ?? c.commitSha ?? '').slice(0, 7)}</code> {c.subject ?? c.message ?? ''}
          </>
        )}
      />
    );
  if (tab === 'docs')
    return (
      <AsyncList<RevRow>
        keyName="docs"
        ticketKey={t.key}
        path={`/tickets/${key}/spec/changes`}
        empty={ko.ticketDetail.tabEmpty}
        render={(r) => (
          <>
            <code>{r.path}</code> {r.summary}{' '}
            <Link to={`/t/${key}/diff?to=${encodeURIComponent(r.commitSha)}`}>diff</Link>
          </>
        )}
      />
    );
  return (
    <AsyncList<HistoryRow>
      keyName="history"
      ticketKey={t.key}
      path={`/tickets/${key}/history`}
      empty={ko.ticketDetail.historyEmpty}
      render={(h, now) => (
        <>
          <TimeText at={h.createdAt} now={now} /> {h.kind} · {h.event}
          {h.fromValue || h.toValue ? ` (${h.fromValue ?? '—'} → ${h.toValue ?? '—'})` : ''}
        </>
      )}
    />
  );
}

/** 18 4.4절: 관리자는 하위 티켓의 역할만 바꾼다. 다음 run부터 새 역할·새 세션으로 실행된다. */
function PersonaSelect(props: { ticket: Ticket }): ReactNode {
  const { ticket: t } = props;
  const { client } = useSession();
  const qc = useQueryClient();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const change = async (value: string): Promise<void> => {
    if (value === t.persona) return;
    setBusy(true);
    try {
      await client.patch(
        `/tickets/${encodeURIComponent(t.key)}`,
        { persona: value },
        { ifMatch: t.etag },
      );
      toast.success(ko.ticketDetail.personaChanged);
      void qc.invalidateQueries({ queryKey: qk.ticket(t.key) });
      void qc.invalidateQueries({ queryKey: ['comment'] });
    } catch (e) {
      toast.error(isApiError(e) ? e.message : ko.states.networkError);
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <select
        aria-label={ko.ticketDetail.persona}
        value={t.persona ?? ''}
        disabled={busy}
        onChange={(e) => void change(e.target.value)}
      >
        {t.persona ? null : <option value="">{ko.tickets.none}</option>}
        {SUBTASK_PERSONAS.map((p) => (
          <option key={p} value={p}>
            {personaLabel(p)}
          </option>
        ))}
      </select>{' '}
      <small>{ko.ticketDetail.personaHint}</small>
    </>
  );
}

function Props(props: { ticket: Ticket }): ReactNode {
  const { ticket: t } = props;
  const { projects } = useProjectScope();
  const rows: [string, ReactNode][] = [
    [ko.ticketDetail.status, STATUS_LABELS[t.status]],
    [ko.ticketDetail.wait, ko.tickets.waitingFor[t.waitingFor] ?? ko.ticketDetail.none],
    [ko.ticketDetail.priority, <PriorityIcon key="p" priority={t.priority} />],
    [ko.ticketDetail.labels, t.labels.join(', ') || ko.tickets.none],
    [
      ko.ticketDetail.dependsOn,
      t.dependsOn.length === 0
        ? ko.tickets.none
        : t.dependsOn.map((d) => (
            <Link key={d.id} to={`/t/${encodeURIComponent(d.key)}`}>
              {d.key} {d.status === 'done' ? '✓' : ''}{' '}
            </Link>
          )),
    ],
    [
      ko.ticketDetail.relates,
      t.relates.length === 0
        ? ko.tickets.none
        : t.relates.map((d) => (
            <Link key={d.id} to={`/t/${encodeURIComponent(d.key)}`}>
              {d.key}{' '}
            </Link>
          )),
    ],
    [ko.ticketDetail.origin, ko.tickets.origin[t.origin] ?? t.origin],
  ];
  const slug = projects.find((x) => x.id === t.projectId)?.slug;
  if (t.meeting && slug) {
    const m = t.meeting;
    rows.push([
      ko.meeting.sourceLabel,
      <Link
        key="meeting"
        to={`/p/${encodeURIComponent(slug)}/meetings/${encodeURIComponent(m.meetingKey)}?item=${encodeURIComponent(m.itemId)}`}
      >
        {ko.meeting.source(m.meetingKey, m.summaryVersion, m.itemNo)}
      </Link>,
    ]);
  }
  if (t.type === 'subtask') {
    rows.push([
      ko.ticketDetail.persona,
      isTerminalStatus(t.status) ? (
        t.persona ? (
          personaLabel(t.persona)
        ) : (
          ko.tickets.none
        )
      ) : (
        <PersonaSelect key="persona" ticket={t} />
      ),
    ]);
    rows.push([ko.ticketDetail.changeFiles, t.changeFiles?.join(', ') ?? ko.ticketDetail.unknown]);
  }
  rows.push(
    [ko.ticketDetail.created, formatDateTime(t.createdAt)],
    [ko.ticketDetail.updated, formatDateTime(t.updatedAt)],
  );
  return (
    <dl className="props">
      {rows.map(([k, v]) => (
        <div key={k} className="props-row">
          <dt>{k}</dt>
          <dd>{v}</dd>
        </div>
      ))}
    </dl>
  );
}

function IncidentCard(props: { ticket: Ticket; onAck: () => void; busy: boolean }): ReactNode {
  const inc = props.ticket.incident;
  if (!inc) return null;
  const canAck = (inc.grade === 'critical' || inc.grade === 'high') && !inc.ackedAt;
  return (
    <section className="incident-card notice" aria-label={ko.ticketDetail.incident}>
      <h2>{ko.ticketDetail.incident}</h2>
      <p>
        <GradeBadge grade={inc.grade} />{' '}
        {ko.ticketDetail.incidentSummary(inc.severity, inc.importance, inc.occurrenceCount)}
      </p>
      {canAck ? (
        <button type="button" className="btn" disabled={props.busy} onClick={props.onAck}>
          {ko.ticketDetail.ack}
        </button>
      ) : inc.ackedAt ? (
        <p>{ko.ticketDetail.acked(formatDateTime(inc.ackedAt))}</p>
      ) : null}
      {inc.applyState ? (
        <p>
          <ApplyStateBadge state={inc.applyState} />{' '}
          <Link to={`/t/${encodeURIComponent(props.ticket.key)}/apply`}>
            {ko.ticketDetail.applyReview}
          </Link>
        </p>
      ) : null}
    </section>
  );
}

export function TicketDetailPage(): ReactNode {
  const { t: ref = '' } = useParams();
  const { client } = useSession();
  const qc = useQueryClient();
  const toast = useToast();
  const now = useNow();
  const q = useTicket(ref);
  const scope = useProjectScope();
  const [tab, setTab] = useState<Tab>('comments');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [cancelOpen, setCancelOpen] = useState(false);
  const [menu, setMenu] = useState(false);

  if (q.isLoading) return <Skeleton lines={6} onRetry={() => void q.refetch()} />;
  if (q.isError && !q.data) return <ErrorState error={q.error} onRetry={() => void q.refetch()} />;
  const t = q.data;
  if (!t) return null;

  const closed = isTerminalStatus(t.status);
  const refresh = (): void => {
    void qc.invalidateQueries({ queryKey: qk.tickets });
    void qc.invalidateQueries({ queryKey: ['comment'] });
  };

  const run = async (action: TicketAction): Promise<void> => {
    if (action === 'cancel') return setCancelOpen(true);
    setBusy(true);
    setError(null);
    try {
      const next = await client.post<Ticket>(
        `/tickets/${encodeURIComponent(t.key)}/actions/${action}`,
        { expected: { status: t.status, waitingFor: t.waitingFor, holdReason: t.holdReason } },
        { idempotency: true },
      );
      qc.setQueryData(qk.ticket(t.key), next);
      toast.success(ko.ticketDetail.actionDone);
      refresh();
    } catch (e) {
      setError(e);
      // 최신 상태를 불러오되 자동으로 다시 보내지는 않는다(4절 3항).
      void qc.invalidateQueries({ queryKey: qk.ticket(t.key) });
    } finally {
      setBusy(false);
    }
  };

  const releaseDependency = async (depKey: string): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      await client.delete(
        `/tickets/${encodeURIComponent(t.key)}/relations/depends_on/${encodeURIComponent(depKey)}`,
      );
      refresh();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };

  const ack = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      const next = await client.post<Ticket>(`/tickets/${encodeURIComponent(t.key)}/incident/ack`);
      qc.setQueryData(qk.ticket(t.key), next);
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };

  const running = t.running && !closed;
  const queuedText = t.queue ? blockedByText(t.queue.blockedBy, t.queue.blockedDetail) : null;
  const canPause = t.allowedActions.includes('pause');
  const canStop = t.allowedActions.includes('stop');
  const canCancel = t.allowedActions.includes('cancel');
  const projectSlug = scope.projects.find((x) => x.id === t.projectId)?.slug ?? '';

  return (
    <article className="page ticket-detail">
      <header className="detail-head">
        <p className="muted breadcrumb">
          {projectSlug ? `${projectSlug} / ` : ''}
          {t.key}
        </p>
        <h1>
          {t.title} <TypeIcon type={t.type} />
        </h1>
        <div className="detail-status">
          <StatusBadge ticket={t} />
          {t.running ? (
            <Link to={`/t/${encodeURIComponent(t.key)}?tab=runs`} onClick={() => setTab('runs')}>
              {ko.ticketDetail.viewLog}
            </Link>
          ) : null}
        </div>
        {t.type === 'setup' ? (
          <Link className="btn" to={`/projects/${encodeURIComponent(projectSlug)}/setup`}>
            {ko.ticketDetail.openWizard}
          </Link>
        ) : !closed ? (
          <div className="action-bar" role="group" aria-label={ko.ticketDetail.actions}>
            {canPause ? (
              <button
                type="button"
                className="btn"
                disabled={busy}
                onClick={() => void run('pause')}
              >
                {ko.ticketDetail.action.pause}
              </button>
            ) : null}
            {canStop ? (
              <button
                type="button"
                className="btn"
                disabled={busy}
                onClick={() => void run('stop')}
              >
                {ko.ticketDetail.action.stop}
              </button>
            ) : null}
            {canCancel ? (
              <span className="more-menu">
                <button
                  type="button"
                  className="btn"
                  aria-haspopup="menu"
                  aria-expanded={menu}
                  aria-label={ko.ticketDetail.more}
                  onClick={() => setMenu((v) => !v)}
                >
                  ⋯
                </button>
                {menu ? (
                  <ul role="menu" className="menu-list">
                    <li role="none">
                      <button
                        type="button"
                        role="menuitem"
                        className="btn btn-danger"
                        onClick={() => {
                          setMenu(false);
                          setCancelOpen(true);
                        }}
                      >
                        {ko.ticketDetail.cancelTicket}
                      </button>
                    </li>
                  </ul>
                ) : null}
              </span>
            ) : null}
          </div>
        ) : (
          <>
            {t.status === 'done' && ['new_dev', 'issue', 'enhancement'].includes(t.type) ? (
              <RevertButton ticketKey={t.key} />
            ) : null}
            <Link
              className="btn"
              to={`/p/${encodeURIComponent(projectSlug)}/tickets/new?description=${encodeURIComponent(`연관: ${t.key}\n`)}`}
            >
              {ko.ticketDetail.closedActions}
            </Link>
          </>
        )}
      </header>

      {error ? (
        isApiError(error) && error.isConflict ? (
          <ConflictNotice error={error} onRecheck={() => void q.refetch()} />
        ) : (
          <ErrorState error={error} />
        )
      ) : null}
      {q.isError ? <ErrorState error={q.error} stale onRetry={() => void q.refetch()} /> : null}

      {t.waitingFor === 'resource' && t.pause ? (
        <p className="notice" role="status">
          {ko.ticketDetail.resourcePause(
            ko.ticketDetail.resourceCause[t.pause.cause] ?? t.pause.cause,
            resourceDetailText(t.pause),
          )}{' '}
          · <TimeText at={t.pause.pausedAt} now={now} /> · {ko.ticketDetail.autoResume}
        </p>
      ) : null}
      {!running && queuedText && !closed ? (
        <p className="muted">{ko.ticketDetail.queued(queuedText)}</p>
      ) : null}

      <HoldPanel
        ticket={t}
        busy={busy}
        run={(a) => void run(a)}
        releaseDependency={(k) => void releaseDependency(k)}
      />
      <IncidentCard ticket={t} busy={busy} onAck={() => void ack()} />
      <StageStepper ticket={t} />

      <div className="detail-grid">
        <div className="detail-main">
          <section aria-label={ko.ticketDetail.description}>
            <h2 className="sr-only">{ko.ticketDetail.description}</h2>
            {t.description ? (
              <p className="description">{t.description}</p>
            ) : (
              <p className="muted">{ko.ticketDetail.noDescription}</p>
            )}
            {t.attachments.length > 0 ? (
              <ul className="file-list" aria-label={ko.ticketDetail.attachments}>
                {t.attachments
                  .filter((a) => !a.deletedAt)
                  .map((a) => (
                    <li key={a.id}>
                      <a href={`/api/v1/attachments/${encodeURIComponent(a.id)}/content`}>
                        {a.fileName}
                      </a>
                    </li>
                  ))}
              </ul>
            ) : null}
            {t.progress ? (
              <p>
                {ko.ticketDetail.subtasks} {t.progress.done}/{t.progress.total}
              </p>
            ) : null}
          </section>

          <div role="tablist" className="tabs" aria-label={ko.ticketDetail.timeline}>
            {TABS.map((id) => (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={tab === id}
                className="tab"
                onClick={() => setTab(id)}
              >
                {ko.ticketDetail.tabs[id]}
              </button>
            ))}
          </div>
          <div role="tabpanel">
            <TabPanel tab={tab} ticket={t} />
          </div>
        </div>
        <aside className="detail-side" aria-label={ko.ticketDetail.props}>
          <details open>
            <summary>{ko.ticketDetail.props}</summary>
            <Props ticket={t} />
          </details>
        </aside>
      </div>

      {cancelOpen ? (
        <CancelFlow
          ticket={t}
          onClose={() => setCancelOpen(false)}
          onDone={() => void qc.invalidateQueries({ queryKey: qk.ticket(t.key) })}
        />
      ) : null}
    </article>
  );
}
