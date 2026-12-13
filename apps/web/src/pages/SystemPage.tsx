import { useState } from 'react';
import type { ReactNode } from 'react';
import { Link } from 'react-router';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { isApiError } from '../api/errors';
import { qk } from '../api/query-keys';
import type { SystemStatusFull } from '../api/types';
import { useSession } from '../auth/session';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { ErrorState, Skeleton } from '../components/states';
import { useToast } from '../components/Toast';
import { formatClock, formatDateTime } from '../lib/time';
import { ko } from '../messages/ko';
import { formatBytes } from './DashboardPage';
import { SystemTabs } from './SystemTabs';
import { useNow } from './common';

// 13 5.17절 시스템(S-24): 도구·실행 현황·배정 일시중지·디스크·백업·도우미·버전·경고·서버 로그.

const l = ko.system;

export function todayIso(now: number): string {
  const d = new Date(now);
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function DispatchSwitch(props: { status: SystemStatusFull }): ReactNode {
  const { client } = useSession();
  const qc = useQueryClient();
  const toast = useToast();
  const [confirm, setConfirm] = useState<boolean | null>(null);
  const [error, setError] = useState<string | null>(null);
  const paused = props.status.dispatchPaused;
  const m = useMutation({
    mutationFn: (next: boolean) =>
      client.put<SystemStatusFull>('/system/dispatch', { paused: next }),
    onSuccess: (data, next) => {
      qc.setQueryData(['system', 'full'], data);
      void qc.invalidateQueries({ queryKey: qk.systemStatus });
      toast.success(next ? l.dispatchOn : l.dispatchOff);
      setConfirm(null);
    },
    onError: (e) => {
      setConfirm(null);
      setError(
        isApiError(e) && e.code === 'update_in_progress'
          ? l.updateInProgress
          : e instanceof Error
            ? e.message
            : ko.states.networkError,
      );
    },
  });
  return (
    <div>
      <label className="switch">
        <input
          type="checkbox"
          role="switch"
          checked={paused}
          disabled={m.isPending}
          onChange={() => {
            setError(null);
            setConfirm(!paused);
          }}
        />{' '}
        <span>{l.dispatch}</span>
      </label>
      {error ? (
        <p className="field-error" role="alert">
          {error}
        </p>
      ) : null}
      {confirm !== null ? (
        <ConfirmDialog
          title={l.dispatch}
          impact={confirm ? l.dispatchConfirmOn : l.dispatchConfirmOff}
          confirmLabel={confirm ? l.pauseBtn : l.resumeBtn}
          busy={m.isPending}
          onConfirm={() => m.mutate(confirm)}
          onClose={() => setConfirm(null)}
        />
      ) : null}
    </div>
  );
}

function LogControls(): ReactNode {
  const { client } = useSession();
  const toast = useToast();
  const now = useNow();
  const [date, setDate] = useState(() => todayIso(Date.now()));
  const [error, setError] = useState<string | null>(null);
  const setLevel = async (level: 'info' | 'debug'): Promise<void> => {
    setError(null);
    try {
      await client.put('/system/log-level', { level });
      toast.success(l.logLevelChanged);
    } catch (e) {
      setError(e instanceof Error ? e.message : ko.states.networkError);
    }
  };
  return (
    <section className="card" aria-labelledby="logs-title">
      <h2 id="logs-title">{l.logs}</h2>
      <div className="btn-row">
        <span>{l.logLevel}</span>
        <button type="button" className="btn btn-small" onClick={() => void setLevel('info')}>
          info
        </button>
        <button type="button" className="btn btn-small" onClick={() => void setLevel('debug')}>
          debug
        </button>
        <span className="muted">{l.logLevelDebugNote}</span>
      </div>
      <div className="btn-row">
        <input
          type="date"
          aria-label={l.logDownload}
          value={date}
          max={todayIso(now)}
          onChange={(e) => setDate(e.target.value)}
        />
        <a
          className="btn btn-small"
          download
          href={client.url('/system/logs/download', { source: 'server', date })}
        >
          {l.logDownload}
        </a>
      </div>
      {error ? (
        <p className="field-error" role="alert">
          {error}
        </p>
      ) : null}
    </section>
  );
}

export function SystemPage(): ReactNode {
  const { client } = useSession();
  const qc = useQueryClient();
  const toast = useToast();
  const now = useNow();
  const q = useQuery({
    queryKey: ['system', 'full'],
    queryFn: () => client.get<SystemStatusFull>('/system/status'),
  });
  const recheck = useMutation({
    mutationFn: () => client.post<SystemStatusFull>('/system/check'),
    onSuccess: (data) => {
      qc.setQueryData(['system', 'full'], data);
      toast.success(l.rechecked);
    },
    onError: (e) => toast.error(e instanceof Error ? e.message : ko.states.networkError),
  });

  let body: ReactNode;
  if (q.isLoading) body = <Skeleton lines={5} onRetry={() => void q.refetch()} />;
  else if (q.isError || !q.data)
    body = <ErrorState error={q.error} onRetry={() => void q.refetch()} />;
  else {
    const s = q.data;
    body = (
      <>
        {s.warnings.length > 0 ? (
          <section className="card" aria-labelledby="warn-title">
            <h2 id="warn-title">{l.warnings}</h2>
            <ul className="plain">
              {s.warnings.map((w) => (
                <li key={w.code} className="notice notice-warn">
                  ⚠ {w.message}
                </li>
              ))}
            </ul>
          </section>
        ) : null}
        <section className="card" aria-labelledby="run-title">
          <h2 id="run-title">{l.running}</h2>
          <p>
            {l.aiRunning(s.running.ai, s.max.ai)} · {l.buildRunning(s.running.build, s.max.build)} ·{' '}
            {l.queued(s.queued)}
          </p>
          <p className="muted">
            {s.limit ? l.limitResume(formatClock(s.limit.resumeAt, now)) : l.noLimit}
            {s.aiBlocked ? ` · ${l.aiBlocked}: ${s.aiBlocked.reason}` : ''}
          </p>
          <DispatchSwitch status={s} />
        </section>
        <section className="card" aria-labelledby="disk-title">
          <h2 id="disk-title">{l.disk}</h2>
          <p>
            {formatBytes(s.disk.freeBytes)}{' '}
            {s.disk.blocked ? <strong role="status">⛔ {l.diskBlocked}</strong> : null}{' '}
            <Link to="/system/cleanup">{l.cleanupLink}</Link>
          </p>
        </section>
        <section className="card" aria-labelledby="bk-title">
          <h2 id="bk-title">{l.backup}</h2>
          {s.lastBackup ? (
            <p>
              {formatDateTime(s.lastBackup.at)} · {s.lastBackup.ok ? l.backupOk : l.backupFail} ·{' '}
              {formatBytes(s.lastBackup.sizeBytes)}
            </p>
          ) : (
            <p className="notice notice-warn">
              ⚠ {l.backupNone}. {l.backupNoneWarn}
            </p>
          )}
        </section>
        <section className="card" aria-labelledby="tools-title">
          <div className="page-head">
            <h2 id="tools-title">{l.tools}</h2>
            <button
              type="button"
              className="btn btn-small"
              disabled={recheck.isPending}
              onClick={() => recheck.mutate()}
            >
              {l.recheck}
            </button>
          </div>
          <table className="ticket-table">
            <tbody>
              {s.tools.map((t) => (
                <tr key={t.name}>
                  <th scope="row">{t.name}</th>
                  <td>{t.ok ? `✓ ${l.toolOk}` : `⚠ ${l.toolBad}`}</td>
                  <td className="muted">{t.version ?? t.message ?? ''}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {s.checkedAt ? (
            <p className="muted">
              {l.checkedAt} {formatDateTime(s.checkedAt)}
            </p>
          ) : null}
        </section>
        <section className="card" aria-labelledby="helpers-title">
          <h2 id="helpers-title">{l.helpers}</h2>
          <ul className="plain">
            {(['rootd', 'updater', 'monitor'] as const).map((h) => (
              <li key={h}>
                {l.helperNames[h]}: <strong>{l.helperState[s.helpers[h]]}</strong>
              </li>
            ))}
          </ul>
          <p className="muted">
            {l.version}: {s.version.tag ?? '—'} ({s.version.commit?.slice(0, 7) ?? '—'})
          </p>
        </section>
        <LogControls />
      </>
    );
  }

  return (
    <section className="page system">
      <div className="page-head">
        <h1>{l.title}</h1>
      </div>
      <SystemTabs />
      {body}
    </section>
  );
}
