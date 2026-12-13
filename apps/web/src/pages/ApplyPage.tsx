import { useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { Link, useParams } from 'react-router';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { newIdempotencyKey } from '../api/client';
import { isApiError } from '../api/errors';
import { qk } from '../api/query-keys';
import type { ApplyDiff, ApplyView } from '../api/types';
import { useSession } from '../auth/session';
import { ApplyStateBadge } from '../components/badges';
import { Dialog } from '../components/Dialog';
import { ReauthDialog } from '../components/ReauthDialog';
import { EmptyState, ErrorState, Skeleton } from '../components/states';
import { useToast } from '../components/Toast';
import { ko } from '../messages/ko';
import { DiffList } from './DiffView';
import { diffTotals, type SpecDiffFile } from './spec-model';

// 13 5.20절 운영 반영 승인(S-28): 불충족 조건·보호 영역 확인·C..M diff, 승인(재인증 후 확인 1회)·거부(사유 필수).
// 진행 중에는 5초마다 다시 읽고, 서버가 재시작되면 연결이 돌아올 때까지 안내한다.

const l = ko.apply;
const IN_FLIGHT = ['queued', 'applying'];
type Block = 'stale' | 'decided' | 'expired' | null;

export function blockOf(err: unknown): Block {
  if (!isApiError(err)) return null;
  if (err.code === 'stale_target') return 'stale';
  if (err.code === 'already_decided') return 'decided';
  if (err.code === 'approval_expired') return 'expired';
  return null;
}

export function unmetIds(v: Pick<ApplyView, 'conditions'>): string[] {
  return v.conditions.filter((c) => !c.passed).map((c) => c.id);
}

export function ApplyPage(): ReactNode {
  const { t: ticketKey = '' } = useParams();
  const { client } = useSession();
  const qc = useQueryClient();
  const toast = useToast();
  const [confirm, setConfirm] = useState(false);
  const [reauth, setReauth] = useState(false);
  const [rejecting, setRejecting] = useState(false);
  const [opinion, setOpinion] = useState('');
  const [reason, setReason] = useState('');
  const [ackProtected, setAckProtected] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<unknown>(null);

  const view = useQuery({
    queryKey: ['apply', ticketKey],
    queryFn: () => client.get<ApplyView>(`/tickets/${encodeURIComponent(ticketKey)}/apply`),
    retry: false,
    refetchInterval: (q) => (IN_FLIGHT.includes(q.state.data?.applyState ?? '') ? 5000 : false),
  });
  const v = view.data;
  const diff = useQuery({
    queryKey: ['apply', ticketKey, 'diff', v?.toCommitSha],
    queryFn: () => client.get<ApplyDiff>(`/tickets/${encodeURIComponent(ticketKey)}/apply/diff`),
    enabled: !!v,
    retry: false,
  });

  if (view.isLoading) return <Skeleton lines={5} />;
  if (view.isError) {
    if (isApiError(view.error) && view.error.code === 'not_found') {
      return <EmptyState message={l.notApply} />;
    }
    return (
      <>
        {!isApiError(view.error) ? (
          <p role="alert" className="notice notice-warn">
            {l.unreachable}
          </p>
        ) : null}
        <ErrorState error={view.error} onRetry={() => void view.refetch()} />
      </>
    );
  }
  if (!v) return null;

  const pending = v.approval?.state === 'pending' ? v.approval : null;
  const block = blockOf(err);
  const updaterOk = v.updater === 'ok';
  const unmet = unmetIds(v);
  const files: SpecDiffFile[] = (diff.data?.files ?? []).map((f) => ({
    path: f.path,
    oldPath: f.oldPath,
    oldContent: '',
    newContent: '',
    patch: f.patch,
    linesAdded: f.linesAdded,
    linesDeleted: f.linesDeleted,
  }));
  const totals = diffTotals(files);
  const needAck = v.protectedFiles.length > 0;
  const canDecide = !!pending && !block && v.applyState === 'approval_waiting';
  const canApprove = canDecide && updaterOk && (!needAck || ackProtected);
  const inFlight = IN_FLIGHT.includes(v.applyState);
  const latest = v.updates[0];
  const refresh = (): void => {
    void qc.invalidateQueries({ queryKey: ['apply', ticketKey] });
    void qc.invalidateQueries({ queryKey: qk.ticket(ticketKey) });
    void qc.invalidateQueries({ queryKey: qk.tickets });
    void qc.invalidateQueries({ queryKey: qk.inbox });
    void qc.invalidateQueries({ queryKey: ['incident'] });
  };

  const approve = async (): Promise<void> => {
    if (busy || !pending) return;
    setBusy(true);
    setErr(null);
    try {
      await client.post(
        `/approvals/${encodeURIComponent(pending.id)}/approve`,
        {
          commitSha: pending.commitSha,
          ...(opinion.trim() ? { opinion: opinion.trim() } : {}),
          ...(needAck ? { acknowledgeProtected: true } : {}),
        },
        { idempotency: newIdempotencyKey() },
      );
      toast.success(l.approved);
      setConfirm(false);
      refresh();
    } catch (x) {
      if (isApiError(x) && x.code === 'reauth_required') {
        setConfirm(false);
        setReauth(true);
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
    if (busy || !pending || !reason.trim()) return;
    setBusy(true);
    setErr(null);
    try {
      await client.post(
        `/approvals/${encodeURIComponent(pending.id)}/reject`,
        { commitSha: pending.commitSha, reason: reason.trim() },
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

  if (reauth) {
    return (
      <ReauthDialog
        client={client}
        onClose={() => setReauth(false)}
        // 재인증 뒤 원래 요청을 자동 실행하지 않고 확인 창으로 돌아간다(13 4절 6항).
        onDone={() => {
          setReauth(false);
          setConfirm(true);
        }}
      />
    );
  }

  const from = v.fromCommitSha.slice(0, 7);
  const to = v.toCommitSha.slice(0, 7);
  return (
    <section className="page approval apply">
      <header className="approval-head">
        <h1>{l.approvalTitle(ticketKey)}</h1>
        <p className="muted">
          {l.versionLine(from, to)} <ApplyStateBadge state={v.applyState as never} /> ·{' '}
          {l.migration(v.hasMigration)}
        </p>
        {l.stateNote[v.applyState] ? <p>{l.stateNote[v.applyState]}</p> : null}
        <Link className="btn btn-small" to={`/t/${encodeURIComponent(ticketKey)}`}>
          {l.openTicket}
        </Link>
      </header>
      {inFlight ? (
        <p role="status" className="notice">
          {l.restarting}
          {latest ? ` ${l.progress(latest.step)}` : ''}
        </p>
      ) : null}
      {block ? (
        <p role="alert" className="notice notice-warn">
          {block === 'stale' ? l.stale : block === 'expired' ? l.expired : l.decided}
        </p>
      ) : null}
      {!updaterOk ? (
        <p role="alert" className="notice notice-warn">
          {l.manualGuide}
        </p>
      ) : null}
      <p>{unmet.length > 0 ? l.unmet(unmet.join(', ')) : l.allMet}</p>
      <details>
        <summary>{l.conditions}</summary>
        <ul className="plain">
          {v.conditions.map((c) => (
            <li key={c.id}>
              {c.passed ? '✓' : '✕'} {c.id} {c.detail}
            </li>
          ))}
        </ul>
      </details>
      {needAck ? (
        <div className="notice notice-warn">
          <p>⚠ {l.protectedTitle(v.protectedFiles.length)}</p>
          <ul className="plain">
            {v.protectedFiles.map((f) => (
              <li key={f}>
                <code>{f}</code>
              </li>
            ))}
          </ul>
          {canDecide ? (
            <label>
              <input
                type="checkbox"
                checked={ackProtected}
                onChange={(e) => setAckProtected(e.target.checked)}
              />{' '}
              {l.protectedConfirm}
            </label>
          ) : null}
        </div>
      ) : null}
      <div className="approval-body">
        <nav aria-label={l.commits(v.commits.length)} className="approval-docs">
          <h2>{l.commits(v.commits.length)}</h2>
          <ul className="plain">
            {v.commits.map((c) => (
              <li key={c.sha}>
                <code>{c.sha.slice(0, 7)}</code> {c.subject}
              </li>
            ))}
          </ul>
        </nav>
        <div className="approval-diff">
          <h2>{l.diffTitle}</h2>
          {diff.isLoading ? (
            <Skeleton lines={4} />
          ) : diff.isError ? (
            <ErrorState error={diff.error} onRetry={() => void diff.refetch()} />
          ) : (
            <>
              {diff.data?.truncated ? <p className="muted">{l.diffTruncated}</p> : null}
              <p className="muted">{ko.spec.lines(totals.added, totals.deleted)}</p>
              <DiffList files={files} />
            </>
          )}
        </div>
      </div>
      {v.updates.length > 0 ? (
        <section aria-label={l.history}>
          <h2>{l.history}</h2>
          <ul className="plain">
            {v.updates.map((u) => (
              <li key={u.id}>
                {u.tagName ?? u.toCommitSha.slice(0, 7)} · {u.result ?? l.progress(u.step)}
                {u.failureSummary ? ` · ${u.failureSummary}` : ''}
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      {canDecide ? (
        <footer className="approval-actions">
          <label>
            {l.opinion}
            <input value={opinion} maxLength={2000} onChange={(e) => setOpinion(e.target.value)} />
          </label>
          <button type="button" className="btn" onClick={() => setRejecting(true)}>
            {l.reject}
          </button>{' '}
          <button
            type="button"
            className="btn btn-primary"
            disabled={!canApprove}
            onClick={() => setConfirm(true)}
          >
            {l.approve}
          </button>
        </footer>
      ) : null}

      {confirm && pending ? (
        <Dialog
          title={l.approveTitle}
          onClose={() => setConfirm(false)}
          description={l.approveImpact(from, to, v.commits.length)}
          footer={
            <button
              type="button"
              className="btn btn-primary"
              disabled={busy}
              onClick={() => void approve()}
            >
              {l.approveConfirm}
            </button>
          }
        >
          {opinion.trim() ? <blockquote>{opinion.trim()}</blockquote> : null}
        </Dialog>
      ) : null}
      {rejecting ? (
        <Dialog title={l.rejectTitle} onClose={() => setRejecting(false)}>
          <form onSubmit={(e) => void reject(e)} className="form">
            <label>
              {l.rejectReason}
              <textarea
                rows={4}
                value={reason}
                maxLength={10_000}
                onChange={(e) => setReason(e.target.value)}
              />
            </label>
            <div className="dialog-actions">
              <button type="submit" className="btn btn-primary" disabled={busy || !reason.trim()}>
                {l.rejectConfirm}
              </button>
            </div>
          </form>
        </Dialog>
      ) : null}
    </section>
  );
}
