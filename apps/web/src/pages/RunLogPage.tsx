import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Link, useLocation, useParams } from 'react-router';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { personaLabel } from '@devserver/shared';
import type { RunDetail, Ticket } from '../api/types';
import { useSession } from '../auth/session';
import { useEventSourceFactory } from '../app/connection';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { useToast } from '../components/Toast';
import { ErrorState, Skeleton } from '../components/states';
import { formatClock } from '../lib/time';
import { ko } from '../messages/ko';
import { useNow } from './common';
import { LOG_FILTERS, filterItems, formatDuration } from './run-log-model';
import type { LogFilter } from './run-log-model';
import { useLogStream } from './useLogStream';

// 13 5.8절 실행 로그(S-08). 항목은 문자로만 표시하고 HTML·Markdown으로 해석하지 않는다.

const RAW_FILES = ['prompt', 'args', 'stream', 'stderr', 'result'] as const;

const STATE_TEXT = {
  connecting: ko.runLog.connecting,
  live: ko.runLog.live,
  reconnecting: ko.runLog.reconnecting,
  ended: ko.runLog.ended,
  expired: ko.runLog.expiredShort,
  too_many: ko.runLog.tooManyShort,
} as const;

function Json(props: { value: unknown }): ReactNode {
  if (props.value === null || props.value === undefined) return <span className="muted">—</span>;
  return <pre className="json-view">{JSON.stringify(props.value, null, 2)}</pre>;
}

export function RunLogPage(): ReactNode {
  const { id = '' } = useParams();
  const location = useLocation();
  const kind: 'run' | 'command' = location.pathname.startsWith('/command-runs') ? 'command' : 'run';
  const { client } = useSession();
  const factory = useEventSourceFactory();
  const qc = useQueryClient();
  const toast = useToast();
  const now = useNow(1000);
  const [filter, setFilter] = useState<LogFilter>('all');
  const [auto, setAuto] = useState(true);
  const [stopOpen, setStopOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const listRef = useRef<HTMLDivElement>(null);

  const detail = useQuery({
    queryKey: ['run', 'detail', id],
    enabled: kind === 'run',
    queryFn: () => client.get<RunDetail>(`/runs/${encodeURIComponent(id)}`),
  });
  const ticketId = detail.data?.run.ticketKey ?? detail.data?.run.ticketId;
  const ticket = useQuery({
    queryKey: ['tickets', 'detail', ticketId ?? '', 'for-run'],
    enabled: !!ticketId,
    queryFn: () => client.get<Ticket>(`/tickets/${encodeURIComponent(ticketId!)}`),
  });

  const stream = useLogStream({ client, kind, id, createEventSource: factory });
  const visible = filterItems(stream.buffer.items, filter);

  useEffect(() => {
    const el = listRef.current;
    if (auto && el) el.scrollTop = el.scrollHeight;
  }, [auto, visible.length]);

  // 스트림이 끝나면 실행 정보(상태·턴·비용)를 다시 읽는다.
  const ended = stream.state === 'ended';
  useEffect(() => {
    if (ended) void qc.invalidateQueries({ queryKey: ['run', 'detail', id] });
  }, [ended, qc, id]);

  const onScroll = (): void => {
    const el = listRef.current;
    if (!el) return;
    const fromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    if (fromBottom > 40 && auto) setAuto(false);
  };
  const toBottom = (): void => {
    setAuto(true);
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  };

  const run = detail.data?.run;
  const t = ticket.data;
  const status = run
    ? ended && stream.end
      ? stream.end.status
      : run.status
    : (stream.end?.status ?? null);
  const running = kind === 'run' ? status === 'running' : stream.state === 'live';
  const title = kind === 'run' ? ko.runLog.runTitle(run?.attemptNo ?? 1) : ko.runLog.commandTitle;
  const elapsed = run ? formatDuration((running ? now : (run.endedAt ?? now)) - run.startedAt) : '';

  const stop = async (): Promise<void> => {
    if (!t) return;
    setBusy(true);
    try {
      await client.post(
        `/tickets/${encodeURIComponent(t.key)}/actions/stop`,
        { expected: { status: t.status, waitingFor: t.waitingFor, holdReason: t.holdReason } },
        { idempotency: true },
      );
      toast.success(ko.ticketDetail.actionDone);
      setStopOpen(false);
      void qc.invalidateQueries({ queryKey: ['tickets'] });
    } catch (e) {
      toast.error(e instanceof Error ? e.message : ko.states.networkError);
    } finally {
      setBusy(false);
    }
  };

  if (kind === 'run' && detail.isLoading) {
    return (
      <section className="page run-log">
        <Skeleton lines={6} onRetry={() => void detail.refetch()} />
      </section>
    );
  }
  if (kind === 'run' && detail.isError && !run) {
    return (
      <section className="page run-log">
        <ErrorState error={detail.error} onRetry={() => void detail.refetch()} />
      </section>
    );
  }

  const rawLinks =
    kind === 'run'
      ? RAW_FILES.map((f) => ({
          key: f,
          label: ko.runLog.rawFiles[f],
          href: client.url(`/runs/${encodeURIComponent(id)}/log`, { file: f }),
        }))
      : [
          {
            key: 'output',
            label: ko.runLog.rawCommand,
            href: client.url(`/command-runs/${encodeURIComponent(id)}/log`),
          },
        ];

  return (
    <section className="page run-log">
      <div className="page-head run-head">
        {t ? (
          <Link to={`/t/${encodeURIComponent(t.key)}`}>{ko.runLog.backTo(t.key)}</Link>
        ) : (
          <Link
            to="/"
            onClick={(e) =>
              window.history.length > 1 ? (e.preventDefault(), window.history.back()) : undefined
            }
          >
            {ko.runLog.back}
          </Link>
        )}
        <h1>{title}</h1>
        {status ? (
          <span className={`badge run-status run-${status}`}>
            {running ? '● ' : ''}
            {ko.runLog.status[status] ?? status}
            {run?.interruptReason
              ? ` · ${ko.runLog.interrupt[run.interruptReason] ?? run.interruptReason}`
              : ''}
          </span>
        ) : null}
        {run ? <span className="muted">{elapsed}</span> : null}
        {run?.turns != null ? <span className="muted">{ko.runLog.turns(run.turns)}</span> : null}
        {run?.model ? <span className="muted">{run.model}</span> : null}
        <span className={`muted stream-state stream-${stream.state}`} role="status">
          {STATE_TEXT[stream.state]}
        </span>
        <span className="spacer" />
        {kind === 'run' && running && t?.allowedActions.includes('stop') ? (
          <button type="button" className="btn" onClick={() => setStopOpen(true)}>
            {ko.runLog.stop}
          </button>
        ) : null}
        <details className="raw-menu">
          <summary className="btn">{ko.runLog.raw}</summary>
          <ul>
            {rawLinks.map((l) => (
              <li key={l.key}>
                <a href={l.href} download>
                  {l.label}
                </a>
              </li>
            ))}
          </ul>
        </details>
      </div>

      <div className="log-toolbar">
        <div role="group" aria-label={ko.runLog.filterLabel} className="seg">
          {LOG_FILTERS.map((f) => (
            <button
              key={f}
              type="button"
              className={`btn${filter === f ? ' btn-primary' : ''}`}
              aria-pressed={filter === f}
              onClick={() => setFilter(f)}
            >
              {ko.runLog.filter[f]}
            </button>
          ))}
        </div>
        <label className="check">
          <input type="checkbox" checked={auto} onChange={(e) => setAuto(e.target.checked)} />{' '}
          {ko.runLog.autoScroll}
        </label>
      </div>

      <div className="run-log-body">
        <div className="log-wrap">
          {stream.state === 'expired' ? (
            <p className="state state-empty" role="alert">
              {ko.runLog.expired}
            </p>
          ) : null}
          {stream.state === 'too_many' ? (
            <p className="state state-error" role="alert">
              {ko.runLog.tooMany}
            </p>
          ) : null}
          {stream.buffer.trimmed ? <p className="muted log-trimmed">{ko.runLog.trimmed}</p> : null}
          <div
            className="log-list"
            ref={listRef}
            onScroll={onScroll}
            role="log"
            aria-live="off"
            tabIndex={0}
          >
            {visible.length === 0 && stream.state !== 'expired' && stream.state !== 'too_many' ? (
              <p className="muted">{ko.runLog.empty}</p>
            ) : null}
            {visible.map(({ seq, entry: e }) => {
              const head = (
                <>
                  <time className="log-time">{formatClock(e.at, now)}</time>{' '}
                  <span className={`log-kind log-kind-${e.kind}`}>
                    {e.kind === 'tool' && e.toolName ? e.toolName : e.kind}
                  </span>{' '}
                </>
              );
              const trunc = e.truncated ? (
                <span className="badge badge-truncated">{ko.runLog.truncated}</span>
              ) : null;
              return e.kind === 'tool_result' ? (
                <details key={seq} className={`log-row log-${e.kind}`}>
                  <summary>
                    {head}
                    {trunc}
                  </summary>
                  <pre className="log-text">{e.text}</pre>
                </details>
              ) : (
                <div key={seq} className={`log-row log-${e.kind}`}>
                  {head}
                  <span className="log-text">{e.text}</span> {trunc}
                </div>
              );
            })}
          </div>
          {!auto ? (
            <button type="button" className="btn log-bottom" onClick={toBottom}>
              {ko.runLog.toBottom}
            </button>
          ) : null}
        </div>

        {run ? (
          <aside className="run-side" aria-label={ko.runLog.summary}>
            <dl className="props">
              {run.persona ? (
                <>
                  <dt>{ko.runLog.persona}</dt>
                  <dd>{personaLabel(run.persona)}</dd>
                </>
              ) : null}
              <dt>{ko.runLog.exit}</dt>
              <dd>{run.exitCode ?? '—'}</dd>
              <dt>{ko.runLog.verifyExit}</dt>
              <dd>{run.verifyExitCode ?? '—'}</dd>
              <dt>{ko.runLog.cost}</dt>
              <dd>{run.costUsd != null ? `$${run.costUsd.toFixed(2)}` : '—'}</dd>
              <dt>{ko.runLog.head}</dt>
              <dd>
                <code>{run.headBefore?.slice(0, 7) ?? '—'}</code> →{' '}
                <code>{run.headAfter?.slice(0, 7) ?? '—'}</code>
              </dd>
              {run.failureSummary ? (
                <>
                  <dt>{ko.runLog.failure}</dt>
                  <dd>{run.failureSummary}</dd>
                </>
              ) : null}
            </dl>
            {detail.data && detail.data.commandRuns.length > 0 ? (
              <>
                <h2>{ko.runLog.commands}</h2>
                <ul className="plain">
                  {detail.data.commandRuns.map((c) => (
                    <li key={c.id}>
                      <Link to={`/command-runs/${encodeURIComponent(c.id)}`}>
                        {ko.logs.commandKinds[c.kind] ?? c.kind}
                      </Link>{' '}
                      <code>{c.command}</code> ·{' '}
                      {c.exitCode !== null
                        ? `${ko.runLog.exit} ${c.exitCode}`
                        : (ko.runLog.status[c.status] ?? c.status)}
                    </li>
                  ))}
                </ul>
              </>
            ) : null}
            <details>
              <summary>{ko.runLog.config}</summary>
              <Json value={detail.data?.config} />
            </details>
            <details>
              <summary>{ko.runLog.input}</summary>
              <Json value={detail.data?.input} />
            </details>
          </aside>
        ) : null}
      </div>

      {stopOpen ? (
        <ConfirmDialog
          title={ko.runLog.stop}
          confirmLabel={ko.runLog.stop}
          busy={busy}
          onConfirm={() => void stop()}
          onClose={() => setStopOpen(false)}
        />
      ) : null}
    </section>
  );
}
