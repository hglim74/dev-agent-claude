import { useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { newIdempotencyKey } from '../api/client';
import { isApiError } from '../api/errors';
import { qk } from '../api/query-keys';
import type { Ticket } from '../api/types';
import { useSession } from '../auth/session';
import { Dialog } from '../components/Dialog';
import { EmptyState, ErrorState, Skeleton } from '../components/states';
import { useToast } from '../components/Toast';
import { ko } from '../messages/ko';
import { DiffList } from './DiffView';
import { TimeText, useNow, useProjectScope } from './common';
import {
  diffTotals,
  restoreRequestLink,
  type EditResult,
  type SpecDiffFile,
  type SpecFile,
  type SpecRevision,
} from './spec-model';

// 13 5.14절 이력(S-16): 버전·시각·작업자·요약·티켓·commit·run·승인·±줄. 두 행을 골라 비교, 행 메뉴에서 복원.
// commit 해시 7자 이상을 검색하면 그 commit의 개정·티켓을 보여 준다(06 7.2절).

const l = ko.spec;

function RestoreDialog(props: {
  ticketKey: string;
  rev: SpecRevision;
  baseBlobSha: string | null;
  onClose: () => void;
  onDone: () => void;
}): ReactNode {
  const { client } = useSession();
  const toast = useToast();
  const [summary, setSummary] = useState(`${props.rev.version} 복원`);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const n = [...summary.trim()].length;
  const submit = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    if (busy || n < 1 || n > 60) return;
    setBusy(true);
    setErr(null);
    try {
      await client.post<EditResult>(
        `/tickets/${encodeURIComponent(props.ticketKey)}/spec/restore`,
        {
          path: props.rev.path,
          fromCommitSha: props.rev.commitSha,
          baseBlobSha: props.baseBlobSha,
          summary: summary.trim(),
        },
        { idempotency: newIdempotencyKey() },
      );
      toast.success(l.restoreDone);
      props.onDone();
    } catch (x) {
      setErr(
        isApiError(x) && x.code === 'edit_conflict'
          ? l.editConflict
          : x instanceof Error
            ? x.message
            : ko.states.networkError,
      );
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog title={l.restoreTitle} onClose={props.onClose}>
      <form onSubmit={(e) => void submit(e)} className="form">
        <p>{l.restoreHelp}</p>
        <p>
          <code>{props.rev.path}</code> {props.rev.version}{' '}
          <code>{props.rev.commitSha.slice(0, 7)}</code>
        </p>
        <label>
          {l.summary} <span className="muted">({l.summaryHelp})</span>
          <input value={summary} maxLength={120} onChange={(e) => setSummary(e.target.value)} />
        </label>
        {err ? (
          <p role="alert" className="error-text">
            {err}
          </p>
        ) : null}
        <div className="dialog-actions">
          <button type="button" className="btn" data-dialog-close onClick={props.onClose}>
            {ko.common.close}
          </button>{' '}
          <button type="submit" className="btn btn-primary" disabled={busy || n < 1 || n > 60}>
            {l.restore}
          </button>
        </div>
      </form>
    </Dialog>
  );
}

function CommitLookup(props: { projectId: string }): ReactNode {
  const { client } = useSession();
  const toast = useToast();
  const [sha, setSha] = useState('');
  const [query, setQuery] = useState('');
  const [ticket, setTicket] = useState('');
  const q = useQuery({
    queryKey: ['spec', props.projectId, 'commit', query],
    queryFn: () =>
      client.get<{
        commit: {
          sha: string;
          ticketKey: string | null;
          subject: string;
          origin: string;
          url: string | null;
        };
        revisions: SpecRevision[];
      }>(`/projects/${encodeURIComponent(props.projectId)}/commits/${encodeURIComponent(query)}`),
    enabled: /^[0-9a-f]{7,40}$/i.test(query),
    retry: false,
  });
  const qc = useQueryClient();
  const link = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    if (!q.data || !ticket.trim()) return;
    try {
      await client.put(
        `/projects/${encodeURIComponent(props.projectId)}/commits/${q.data.commit.sha}/ticket`,
        {
          ticket: ticket.trim(),
        },
      );
      toast.success(l.linked);
      void qc.invalidateQueries({ queryKey: ['spec', props.projectId, 'commit'] });
    } catch (x) {
      toast.error(x instanceof Error ? x.message : ko.states.networkError);
    }
  };
  return (
    <section aria-label={l.searchCommit} className="spec-commit-lookup">
      <form
        role="search"
        onSubmit={(e) => {
          e.preventDefault();
          setQuery(sha.trim());
        }}
      >
        <input
          aria-label={l.searchCommit}
          placeholder={l.searchCommit}
          value={sha}
          onChange={(e) => setSha(e.target.value)}
        />{' '}
        <button type="submit" className="btn">
          {l.search}
        </button>
      </form>
      {q.isError ? (
        <p role="alert">{isApiError(q.error) ? q.error.message : l.commitNotFound}</p>
      ) : null}
      {q.data ? (
        <div>
          <p>
            <code>{q.data.commit.sha.slice(0, 7)}</code> {q.data.commit.subject}{' '}
            {q.data.commit.ticketKey ? (
              <Link to={`/t/${encodeURIComponent(q.data.commit.ticketKey)}`}>
                {q.data.commit.ticketKey}
              </Link>
            ) : (
              <span className="muted">{l.noTicket}</span>
            )}
          </p>
          <ul className="plain">
            {q.data.revisions.map((r) => (
              <li key={r.path}>
                <code>{r.path}</code> {r.summary}{' '}
                <span className="muted">{l.lines(r.linesAdded, r.linesDeleted)}</span>
              </li>
            ))}
          </ul>
          {!q.data.commit.ticketKey ? (
            <form onSubmit={(e) => void link(e)}>
              <input
                aria-label={l.ticketKey}
                placeholder={l.ticketKey}
                value={ticket}
                onChange={(e) => setTicket(e.target.value)}
              />{' '}
              <button type="submit" className="btn">
                {l.linkTicket}
              </button>
            </form>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

export function SpecHistoryPage(): ReactNode {
  const { client } = useSession();
  const scope = useProjectScope();
  const now = useNow();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const [sp] = useSearchParams();
  const path = sp.get('path') ?? '';
  const refKey = sp.get('ref') ?? 'default';
  const [picked, setPicked] = useState<string[]>([]);
  const [restoring, setRestoring] = useState<SpecRevision | null>(null);
  const project = scope.project;
  const pid = project?.id ?? '';
  const base = `/projects/${encodeURIComponent(pid)}/spec`;

  const hist = useQuery({
    queryKey: ['spec', pid, 'history', refKey, path],
    queryFn: () => client.get<{ items: SpecRevision[] }>(`${base}/history`, { path, ref: refKey }),
    enabled: pid !== '' && path !== '',
  });
  // 복원 가능 여부는 티켓 브랜치의 현재 파일(`editable`)로 판단한다.
  const cur = useQuery({
    queryKey: ['spec', pid, 'history-file', refKey, path],
    queryFn: () => client.get<SpecFile>(`${base}/file`, { path, ref: refKey }),
    enabled: pid !== '' && path !== '' && refKey !== 'default',
    retry: false,
  });

  if (scope.loading) return <Skeleton lines={3} />;
  if (!project || path === '') return <EmptyState message={ko.states.notFoundItem} />;
  const toggle = (sha: string): void =>
    setPicked((c) =>
      c.includes(sha)
        ? c.filter((x) => x !== sha)
        : c.length >= 2
          ? [c[1] as string, sha]
          : [...c, sha],
    );
  const items = hist.data?.items ?? [];
  const compare = (): void => {
    const rows = items.filter((r) => picked.includes(r.commitSha));
    if (rows.length !== 2) return;
    const [newer, older] =
      rows[0]!.createdAt >= rows[1]!.createdAt ? [rows[0]!, rows[1]!] : [rows[1]!, rows[0]!];
    void navigate(
      `/p/${encodeURIComponent(project.slug)}/spec/diff?path=${encodeURIComponent(path)}&from=${older.commitSha}&to=${newer.commitSha}`,
    );
  };
  const editable = refKey !== 'default' && cur.data?.editable === true;

  return (
    <section className="page spec-history">
      <div className="page-head">
        <h1>{l.historyTitle(path)}</h1>
        <button type="button" className="btn" disabled={picked.length !== 2} onClick={compare}>
          {l.compare}
        </button>{' '}
        {picked.length !== 2 ? <span className="muted">{l.pickTwo}</span> : null}
      </div>
      {hist.isLoading ? (
        <Skeleton lines={4} />
      ) : hist.isError ? (
        <ErrorState error={hist.error} onRetry={() => void hist.refetch()} />
      ) : items.length === 0 ? (
        <EmptyState message={l.historyEmpty} />
      ) : (
        <div className="table-wrap">
          <table className="table spec-history-table">
            <thead>
              <tr>
                <th />
                <th>{l.cols.version}</th>
                <th>{l.cols.at}</th>
                <th>{l.cols.author}</th>
                <th>{l.cols.summary}</th>
                <th>{l.cols.ticket}</th>
                <th>{l.cols.commit}</th>
                <th>{l.cols.run}</th>
                <th>{l.cols.approval}</th>
                <th>{l.cols.lines}</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {items.map((r) => (
                <tr key={`${r.commitSha}:${r.path}`}>
                  <td>
                    <input
                      type="checkbox"
                      aria-label={`${r.version} ${l.compare}`}
                      checked={picked.includes(r.commitSha)}
                      onChange={() => toggle(r.commitSha)}
                    />
                  </td>
                  <td>{r.version}</td>
                  <td>
                    <TimeText at={r.createdAt} now={now} />
                  </td>
                  <td>{l.author[r.author]}</td>
                  <td>{r.summary}</td>
                  <td>
                    {r.ticketKey ? (
                      <Link to={`/t/${encodeURIComponent(r.ticketKey)}`}>{r.ticketKey}</Link>
                    ) : (
                      <span className="muted">{l.noTicket}</span>
                    )}
                  </td>
                  <td>
                    <Link
                      to={`/p/${encodeURIComponent(project.slug)}/spec/diff?path=${encodeURIComponent(r.path)}&to=${r.commitSha}`}
                    >
                      <code>{r.commitSha.slice(0, 7)}</code>
                    </Link>
                  </td>
                  <td>{r.runId ? <code>{r.runId.slice(0, 8)}</code> : '—'}</td>
                  <td>{r.approvalStatus ? l.status[r.approvalStatus] : '—'}</td>
                  <td>{l.lines(r.linesAdded, r.linesDeleted)}</td>
                  <td>
                    {editable ? (
                      <button
                        type="button"
                        className="btn btn-small"
                        onClick={() => setRestoring(r)}
                      >
                        {l.restore}
                      </button>
                    ) : (
                      <Link
                        className="btn btn-small"
                        to={restoreRequestLink(project.slug, r.path, r.version, r.commitSha)}
                      >
                        {l.restoreRequest}
                      </Link>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <CommitLookup projectId={pid} />
      {restoring ? (
        <RestoreDialog
          ticketKey={refKey}
          rev={restoring}
          baseBlobSha={cur.data?.document.blobSha ?? null}
          onClose={() => setRestoring(null)}
          onDone={() => {
            setRestoring(null);
            void qc.invalidateQueries({ queryKey: ['spec'] });
          }}
        />
      ) : null}
    </section>
  );
}

/** `/p/:p/spec/diff?path&from&to` 와 `/t/:t/diff?to` */
export function SpecDiffPage(): ReactNode {
  const { client } = useSession();
  const scope = useProjectScope();
  const { t: ticketKey } = useParams();
  const [sp] = useSearchParams();
  const [rendered, setRendered] = useState(false);
  const path = sp.get('path') ?? '';
  const from = sp.get('from') ?? undefined;
  const to = sp.get('to') ?? undefined;

  const ticket = useQuery({
    queryKey: qk.ticket(ticketKey ?? ''),
    queryFn: () => client.get<Ticket>(`/tickets/${encodeURIComponent(ticketKey ?? '')}`),
    enabled: !!ticketKey,
  });
  const pid = ticketKey ? ticket.data?.projectId : scope.project?.id;
  const diff = useQuery({
    queryKey: ['spec', pid, 'diff', ticketKey ?? path, from, to],
    queryFn: () =>
      client.get<{ files: SpecDiffFile[] }>(
        `/projects/${encodeURIComponent(pid as string)}/spec/diff`,
        {
          ...(ticketKey ? { ticket: ticketKey } : { path }),
          from,
          to,
        },
      ),
    enabled: !!pid && (!!ticketKey || (path !== '' && !!to)),
    retry: false,
  });
  const view = useQuery({
    queryKey: ['spec', pid, 'diff-render', path, to],
    queryFn: () =>
      client.get<SpecFile>(`/projects/${encodeURIComponent(pid as string)}/spec/file`, {
        path,
        commit: to,
        render: true,
      }),
    enabled: rendered && !!pid && !ticketKey && !!to,
    retry: false,
  });

  if (scope.loading || (ticketKey && ticket.isLoading)) return <Skeleton lines={3} />;
  const totals = diffTotals(diff.data?.files ?? []);
  return (
    <section className="page spec-diff">
      <div className="page-head">
        <h1>{l.diffTitle}</h1>
        {diff.data ? (
          <span className="muted">{l.lines(totals.added, totals.deleted)}</span>
        ) : null}{' '}
        {!ticketKey ? (
          <button
            type="button"
            className="btn btn-small"
            aria-pressed={rendered}
            onClick={() => setRendered((v) => !v)}
          >
            {rendered ? l.diffRaw : l.diffRendered}
          </button>
        ) : null}
      </div>
      {diff.isLoading ? (
        <Skeleton lines={4} />
      ) : diff.isError ? (
        isApiError(diff.error) && diff.error.code === 'commit_not_found' ? (
          <EmptyState message={l.commitNotFound} />
        ) : (
          <ErrorState error={diff.error} onRetry={() => void diff.refetch()} />
        )
      ) : rendered && view.data?.rendered ? (
        // 서버가 이스케이프한 HTML이다(06 4.2절).
        <div className="markdown" dangerouslySetInnerHTML={{ __html: view.data.rendered.html }} />
      ) : diff.data ? (
        <DiffList files={diff.data.files} />
      ) : null}
    </section>
  );
}
