import { useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { Link, Navigate, useParams } from 'react-router';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { newIdempotencyKey } from '../api/client';
import { isApiError } from '../api/errors';
import { qk } from '../api/query-keys';
import type { Approval, Ticket } from '../api/types';
import { useSession } from '../auth/session';
import { Dialog } from '../components/Dialog';
import { EmptyState, ErrorState, Skeleton } from '../components/states';
import { useToast } from '../components/Toast';
import { ko } from '../messages/ko';
import { DiffList } from './DiffView';
import { diffTotals, type PatchLine, type SpecDiffFile } from './spec-model';

// 13 5.9절 승인(S-09): spec 승인 요청의 문서 목록·diff, 줄 코멘트, 승인 확인 시트, 반려 사유.
// 승인은 이 화면의 버튼으로만 한다(KPI-6). 대상이 바뀌거나 만료·처리됐으면 버튼을 끈다.

const l = ko.approval;

type Block = 'expired' | 'stale' | 'decided' | null;

function blockOf(a: Approval | undefined, err: unknown): Block {
  if (a?.state === 'expired') return 'expired';
  if (a && a.state !== 'pending') return 'decided';
  if (isApiError(err)) {
    if (err.code === 'approval_expired') return 'expired';
    if (err.code === 'stale_target') return 'stale';
    if (err.code === 'already_decided') return 'decided';
  }
  return null;
}

function LineComment(props: {
  ticketKey: string;
  commitSha: string;
  path: string;
  line: PatchLine;
  onClose: () => void;
  onDone: () => void;
}): ReactNode {
  const { client } = useSession();
  const toast = useToast();
  const [body, setBody] = useState('');
  const [busy, setBusy] = useState(false);
  const submit = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    if (busy || !body.trim()) return;
    setBusy(true);
    try {
      await client.post(
        `/tickets/${encodeURIComponent(props.ticketKey)}/comments`,
        {
          body: body.trim(),
          anchor: {
            path: props.path,
            commitSha: props.commitSha,
            lineStart: props.line.newNo,
            lineEnd: props.line.newNo,
            quote: props.line.text.slice(0, 500),
          },
        },
        { idempotency: newIdempotencyKey() },
      );
      toast.success(ko.spec.commentPosted);
      props.onDone();
    } catch (x) {
      toast.error(x instanceof Error ? x.message : ko.states.networkError);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      title={`${l.commentOnLine} · ${props.path}:${props.line.newNo}`}
      onClose={props.onClose}
    >
      <form onSubmit={(e) => void submit(e)} className="form">
        <blockquote className="muted">{props.line.text}</blockquote>
        <label>
          {ko.spec.commentBody}
          <textarea rows={4} value={body} onChange={(e) => setBody(e.target.value)} />
        </label>
        <div className="dialog-actions">
          <button type="button" className="btn" data-dialog-close onClick={props.onClose}>
            {ko.common.close}
          </button>{' '}
          <button type="submit" className="btn btn-primary" disabled={busy || !body.trim()}>
            {ko.spec.addComment}
          </button>
        </div>
      </form>
    </Dialog>
  );
}

export function ApprovalPage(): ReactNode {
  const { t: ticketKey = '', id = '' } = useParams();
  const { client } = useSession();
  const qc = useQueryClient();
  const toast = useToast();
  const [confirm, setConfirm] = useState(false);
  const [rejecting, setRejecting] = useState(false);
  const [opinion, setOpinion] = useState('');
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<unknown>(null);
  const [acknowledge, setAcknowledge] = useState<number | null>(null);
  const [commenting, setCommenting] = useState<{ path: string; line: PatchLine } | null>(null);
  const [openedFile, setOpenedFile] = useState<string | null>(null);

  const ap = useQuery({
    queryKey: ['approval', id],
    queryFn: () => client.get<Approval>(`/approvals/${encodeURIComponent(id)}`),
    retry: false,
  });
  const ticket = useQuery({
    queryKey: qk.ticket(ticketKey),
    queryFn: () => client.get<Ticket>(`/tickets/${encodeURIComponent(ticketKey)}`),
  });
  const a = ap.data;
  const pid = ticket.data?.projectId;
  const diff = useQuery({
    queryKey: ['spec', pid, 'approval-diff', ticketKey, a?.commitSha],
    queryFn: () =>
      client.get<{ files: SpecDiffFile[] }>(
        `/projects/${encodeURIComponent(pid as string)}/spec/diff`,
        {
          ticket: ticketKey,
          to: a?.commitSha,
        },
      ),
    enabled: !!pid && a?.kind === 'spec',
    retry: false,
  });
  const latest = useQuery({
    queryKey: ['approvals', ticketKey, 'latest'],
    queryFn: () =>
      client.get<{ items: Approval[] }>(`/tickets/${encodeURIComponent(ticketKey)}/approvals`),
    enabled: !!a && a.state === 'expired',
  });

  if (ap.isLoading || ticket.isLoading) return <Skeleton lines={5} />;
  if (ap.isError) {
    return isApiError(ap.error) && ap.error.code === 'not_found' ? (
      <EmptyState message={ko.states.notFoundItem} />
    ) : (
      <ErrorState error={ap.error} onRetry={() => void ap.refetch()} />
    );
  }
  if (!a) return null;
  if (a.kind === 'apply')
    return <Navigate to={`/t/${encodeURIComponent(ticketKey)}/apply`} replace />;
  if (a.kind !== 'spec') {
    return (
      <section className="page approval">
        <h1>{l.title(l.kinds[a.kind] ?? a.kind, ticketKey)}</h1>
        <p>{l.other}</p>
        <Link className="btn" to={`/t/${encodeURIComponent(ticketKey)}`}>
          {l.openTicket}
        </Link>
      </section>
    );
  }

  const block = blockOf(a, err);
  const files = diff.data?.files ?? [];
  const totals = diffTotals(files);
  const short = a.commitSha.slice(0, 7);
  const newest = latest.data?.items.find((x) => x.state === 'pending');
  const refresh = (): void => {
    void qc.invalidateQueries({ queryKey: ['approval', id] });
    void qc.invalidateQueries({ queryKey: qk.ticket(ticketKey) });
    void qc.invalidateQueries({ queryKey: qk.tickets });
    void qc.invalidateQueries({ queryKey: qk.inbox });
  };

  const approve = async (ack: boolean): Promise<void> => {
    if (busy) return;
    setBusy(true);
    setErr(null);
    try {
      await client.post(
        `/approvals/${encodeURIComponent(a.id)}/approve`,
        {
          commitSha: a.commitSha,
          ...(opinion.trim() ? { opinion: opinion.trim() } : {}),
          ...(ack ? { acknowledgeUnresolved: true } : {}),
        },
        { idempotency: newIdempotencyKey() },
      );
      toast.success(l.approved);
      setConfirm(false);
      setAcknowledge(null);
      refresh();
    } catch (x) {
      if (isApiError(x) && x.code === 'unresolved_comments') {
        const m = /(\d+)/.exec(x.details[0]?.message ?? x.message);
        setAcknowledge(Number(m?.[1] ?? a.unresolvedCommentCount));
      } else {
        setErr(x);
        setConfirm(false);
        toast.error(x instanceof Error ? x.message : ko.states.networkError);
        refresh();
      }
    } finally {
      setBusy(false);
    }
  };

  const reject = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    if (busy || !reason.trim()) return;
    setBusy(true);
    setErr(null);
    try {
      await client.post(
        `/approvals/${encodeURIComponent(a.id)}/reject`,
        { commitSha: a.commitSha, reason: reason.trim() },
        { idempotency: newIdempotencyKey() },
      );
      toast.success(l.rejected);
      setRejecting(false);
      refresh();
    } catch (x) {
      setErr(x);
      setRejecting(false);
      toast.error(x instanceof Error ? x.message : ko.states.networkError);
      refresh();
    } finally {
      setBusy(false);
    }
  };

  const unresolved = a.unresolvedCommentCount;
  const shown = openedFile ? files.filter((f) => f.path === openedFile) : files;
  return (
    <section className="page approval">
      <header className="approval-head">
        <h1>{l.title(l.kinds[a.kind] ?? a.kind, ticketKey)}</h1>
        <p className="muted">
          {l.basis(a.documents.length)} · {l.commit} <code>{short}</code>{' '}
          <span className="badge">{l.state[a.state]}</span>{' '}
          {unresolved > 0 ? (
            <span className="badge badge-warn">⚠ {l.unresolved(unresolved)}</span>
          ) : null}
        </p>
      </header>
      {block ? (
        <div role="alert" className="notice notice-warn">
          {block === 'expired' ? l.expired : block === 'stale' ? l.stale : l.decided}{' '}
          {newest && newest.id !== a.id ? (
            <Link
              to={`/t/${encodeURIComponent(ticketKey)}/approvals/${encodeURIComponent(newest.id)}`}
            >
              {l.latest}
            </Link>
          ) : null}
        </div>
      ) : null}
      <div className="approval-body">
        <nav aria-label={l.documents(a.documents.length)} className="approval-docs">
          <h2>{l.documents(a.documents.length)}</h2>
          <ul className="plain">
            {a.documents.map((d) => {
              const f = files.find((x) => x.path === d.path);
              return (
                <li key={d.path}>
                  <button
                    type="button"
                    className="btn-link"
                    aria-current={openedFile === d.path ? 'true' : undefined}
                    onClick={() => setOpenedFile((cur) => (cur === d.path ? null : d.path))}
                  >
                    {d.blobSha === null ? '✗ ' : '✓ '}
                    {d.path}
                  </button>{' '}
                  {d.blobSha === null ? <span className="muted">{l.deleted}</span> : null}
                  {f ? (
                    <span className="muted"> {ko.spec.lines(f.linesAdded, f.linesDeleted)}</span>
                  ) : null}
                </li>
              );
            })}
          </ul>
        </nav>
        <div className="approval-diff">
          {diff.isLoading ? (
            <Skeleton lines={4} />
          ) : diff.isError ? (
            <ErrorState error={diff.error} onRetry={() => void diff.refetch()} />
          ) : shown.length === 0 ? (
            <EmptyState message={l.noDiff} />
          ) : (
            <>
              <p className="muted">{ko.spec.lines(totals.added, totals.deleted)}</p>
              <DiffList files={shown} onPickLine={(path, line) => setCommenting({ path, line })} />
            </>
          )}
        </div>
      </div>
      <footer className="approval-actions">
        <label>
          {l.opinion}
          <input value={opinion} maxLength={2000} onChange={(e) => setOpinion(e.target.value)} />
        </label>
        <button type="button" className="btn" disabled={!!block} onClick={() => setRejecting(true)}>
          {l.reject}
        </button>{' '}
        <button
          type="button"
          className="btn btn-primary"
          disabled={!!block}
          onClick={() => setConfirm(true)}
        >
          {l.approve}
        </button>
      </footer>

      {confirm ? (
        <Dialog
          title={l.approveTitle}
          onClose={() => {
            setConfirm(false);
            setAcknowledge(null);
          }}
          description={l.approveImpact(short, a.documents.length)}
          footer={
            <>
              <button
                type="button"
                className="btn"
                data-dialog-close
                onClick={() => {
                  setConfirm(false);
                  setAcknowledge(null);
                }}
              >
                {ko.common.close}
              </button>{' '}
              <button
                type="button"
                className="btn btn-primary"
                disabled={busy}
                onClick={() => void approve(acknowledge !== null)}
              >
                {acknowledge !== null ? l.approveAnyway : l.approveConfirm}
              </button>
            </>
          }
        >
          <p>{l.approveImpact(short, a.documents.length)}</p>
          {opinion.trim() ? <p className="muted">{opinion.trim()}</p> : null}
          {acknowledge !== null ? (
            <p role="alert" className="error-text">
              {l.unresolvedConfirm(acknowledge)}
            </p>
          ) : unresolved > 0 ? (
            <p className="muted">{l.unresolved(unresolved)}</p>
          ) : null}
        </Dialog>
      ) : null}

      {rejecting ? (
        <Dialog title={l.rejectTitle} onClose={() => setRejecting(false)}>
          <form onSubmit={(e) => void reject(e)} className="form">
            <label>
              {l.rejectReason}
              <textarea
                rows={5}
                value={reason}
                maxLength={10000}
                onChange={(e) => setReason(e.target.value)}
              />
            </label>
            <div className="dialog-actions">
              <button
                type="button"
                className="btn"
                data-dialog-close
                onClick={() => setRejecting(false)}
              >
                {ko.common.close}
              </button>{' '}
              <button type="submit" className="btn btn-danger" disabled={busy || !reason.trim()}>
                {l.rejectConfirm}
              </button>
            </div>
          </form>
        </Dialog>
      ) : null}

      {commenting ? (
        <LineComment
          ticketKey={ticketKey}
          commitSha={a.commitSha}
          path={commenting.path}
          line={commenting.line}
          onClose={() => setCommenting(null)}
          onDone={() => {
            setCommenting(null);
            refresh();
          }}
        />
      ) : null}
    </section>
  );
}
