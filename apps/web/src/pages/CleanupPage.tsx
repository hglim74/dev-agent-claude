import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import { isApiError } from '../api/errors';
import type {
  CleanupCandidates,
  CleanupItemRecord,
  CleanupPreview,
  CleanupRunRecord,
  CleanupStatus,
  Page,
} from '../api/types';
import { useSession } from '../auth/session';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { ReauthDialog } from '../components/ReauthDialog';
import { EmptyState, ErrorState, Skeleton } from '../components/states';
import { useToast } from '../components/Toast';
import { formatDateTime } from '../lib/time';
import { ko } from '../messages/ko';
import { formatBytes } from './DashboardPage';
import { LoadMore } from './LogsPage';
import { SystemTabs } from './SystemTabs';

// 13 5.19절 디스크 정리(S-26). 후보는 선택하지 않은 채로 열고 "전체 선택"은 없다.

const l = ko.cleanup;
type Tab = 'candidates' | 'preview' | 'history';

/** 승인 요청 본문(12 11.5절): `runId`와 항목별 `id`·`sizeBytes`·`modifiedAt`·`inode` */
export function approvalBody(
  runId: string,
  items: CleanupItemRecord[],
  selected: ReadonlySet<string>,
): {
  runId: string;
  items: { id: string; sizeBytes: number; modifiedAt: number | null; inode: number | null }[];
} {
  return {
    runId,
    items: items
      .filter((i) => selected.has(i.id) && i.removable)
      .map((i) => ({ id: i.id, sizeBytes: i.sizeBytes, modifiedAt: i.modifiedAt, inode: i.inode })),
  };
}

/** 후보가 바뀌었으면(같은 id의 값이 다르거나 사라졌으면) 해당 선택을 푼다. */
export function pruneSelection(
  selected: ReadonlySet<string>,
  before: CleanupItemRecord[],
  after: CleanupItemRecord[],
): Set<string> {
  const next = new Set<string>();
  for (const id of selected) {
    const a = before.find((i) => i.id === id);
    const b = after.find((i) => i.id === id);
    if (
      a &&
      b &&
      a.sizeBytes === b.sizeBytes &&
      a.modifiedAt === b.modifiedAt &&
      a.inode === b.inode
    )
      next.add(id);
  }
  return next;
}

const dayText = (at: number | null): string => (at === null ? '—' : formatDateTime(at));

function Candidates(): ReactNode {
  const { client } = useSession();
  const qc = useQueryClient();
  const toast = useToast();
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [review, setReview] = useState(false);
  const [reauth, setReauth] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problems, setProblems] = useState<{ path: string; message: string }[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const q = useQuery({
    queryKey: ['cleanup', 'candidates'],
    queryFn: () => client.get<CleanupCandidates>('/cleanup/candidates'),
  });
  const items = q.data?.items ?? [];

  // 다시 읽은 결과에서 바뀐 항목의 선택은 풀어 둔다(`cleanup.updated` 포함).
  const [seen, setSeen] = useState<CleanupItemRecord[]>([]);
  useEffect(() => {
    if (!q.data) return;
    setSelected((cur) => pruneSelection(cur, seen, q.data!.items));
    setSeen(q.data.items);
  }, [q.data]);

  const picked = items.filter((i) => selected.has(i.id));
  const total = picked.reduce((a, i) => a + i.sizeBytes, 0);
  const toggle = (id: string): void =>
    setSelected((cur) => {
      const n = new Set(cur);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });

  const submit = async (): Promise<void> => {
    if (!q.data?.runId || busy) return;
    setBusy(true);
    setError(null);
    try {
      await client.post(
        '/cleanup/candidates/approve',
        approvalBody(q.data.runId, items, selected),
        { idempotency: true },
      );
      toast.success(l.approved);
      setReview(false);
      setSelected(new Set());
      void qc.invalidateQueries({ queryKey: ['cleanup'] });
    } catch (e) {
      if (isApiError(e) && e.status === 403 && e.code === 'reauth_required') {
        setReview(false);
        setReauth(true);
      } else if (isApiError(e) && e.status === 409) {
        // 아무것도 지워지지 않았다: 사유를 보이고 후보를 다시 읽어 선택을 비운다.
        setProblems(
          e.details.length > 0
            ? e.details
            : [{ path: '', message: l.conflicts[e.code] ?? e.message }],
        );
        setReview(false);
        setSelected(new Set());
        void qc.invalidateQueries({ queryKey: ['cleanup'] });
      } else {
        setReview(false);
        setError(e instanceof Error ? e.message : ko.states.networkError);
      }
    } finally {
      setBusy(false);
    }
  };

  if (reauth)
    return (
      <ReauthDialog
        client={client}
        onClose={() => setReauth(false)}
        // 재인증 뒤에는 자동 실행하지 않고 확인 창으로 돌아간다.
        onDone={() => {
          setReauth(false);
          setReview(true);
        }}
      />
    );

  if (q.isLoading) return <Skeleton lines={4} onRetry={() => void q.refetch()} />;
  if (q.isError) return <ErrorState error={q.error} onRetry={() => void q.refetch()} />;
  return (
    <>
      {q.data?.scannedAt ? (
        <p className="muted">{l.scanInfo(dayText(q.data.scannedAt), dayText(q.data.expiresAt))}</p>
      ) : null}
      {q.data?.partial ? <p className="notice notice-warn">{l.partial}</p> : null}
      {problems ? (
        <div role="alert" className="notice notice-warn">
          <p>{l.staleNote}</p>
          <ul className="plain">
            {problems.map((p, i) => (
              <li key={`${p.path}-${i}`}>
                {p.path ? <code>{p.path}</code> : null} {p.message}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {error ? (
        <p className="field-error" role="alert">
          {error}
        </p>
      ) : null}
      {items.length === 0 ? (
        <EmptyState message={l.noCandidates} />
      ) : (
        <table className="ticket-table cleanup-table">
          <thead>
            <tr>
              <th scope="col">{l.select}</th>
              <th scope="col">{l.colPath}</th>
              <th scope="col">{l.colRule}</th>
              <th scope="col">{l.colSize}</th>
              <th scope="col">{l.colModified}</th>
              <th scope="col">{l.colImpact}</th>
            </tr>
          </thead>
          <tbody>
            {items.map((i) => (
              <tr key={i.id}>
                <td>
                  {i.removable ? (
                    <input
                      type="checkbox"
                      aria-label={`${l.select}: ${i.path}`}
                      checked={selected.has(i.id)}
                      onChange={() => toggle(i.id)}
                    />
                  ) : (
                    <span className="muted">{l.notRemovable}</span>
                  )}
                </td>
                <td className="path-cell">{i.path}</td>
                <td>{i.rule}</td>
                <td>{formatBytes(i.sizeBytes)}</td>
                <td>{dayText(i.modifiedAt)}</td>
                <td>{i.impact || (i.removable ? '' : l.unknownImpact)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <div className="cleanup-bar">
        <span>{l.selected(picked.length, formatBytes(total))}</span>{' '}
        <button
          type="button"
          className="btn btn-danger"
          disabled={picked.length === 0}
          onClick={() => setReview(true)}
        >
          {l.review}
        </button>
      </div>
      {review ? (
        <ConfirmDialog
          title={l.reviewTitle}
          impact={`${l.total(formatBytes(total))} · ${l.reviewWarn}`}
          confirmLabel={l.confirmDelete}
          danger
          busy={busy}
          onConfirm={() => void submit()}
          onClose={() => setReview(false)}
        >
          <ul className="plain path-list">
            {picked.map((i) => (
              <li key={i.id}>
                <code>{i.path}</code> <span className="muted">{formatBytes(i.sizeBytes)}</span>
              </li>
            ))}
          </ul>
        </ConfirmDialog>
      ) : null}
    </>
  );
}

function Preview(): ReactNode {
  const { client } = useSession();
  const q = useQuery({
    queryKey: ['cleanup', 'preview'],
    queryFn: () => client.get<CleanupPreview>('/cleanup/preview'),
    gcTime: 0,
  });
  if (q.isLoading) return <Skeleton lines={4} onRetry={() => void q.refetch()} />;
  if (q.isError || !q.data) return <ErrorState error={q.error} onRetry={() => void q.refetch()} />;
  if (q.data.items.length === 0) return <EmptyState message={l.previewEmpty} />;
  return (
    <>
      <p>{l.previewTotal(formatBytes(q.data.estimatedBytes))}</p>
      <table className="ticket-table cleanup-table">
        <thead>
          <tr>
            <th scope="col">{l.colRule}</th>
            <th scope="col">{l.colPath}</th>
            <th scope="col">{l.colSize}</th>
            <th scope="col">{l.items}</th>
            <th scope="col">{l.reason}</th>
          </tr>
        </thead>
        <tbody>
          {q.data.items.map((i) => (
            <tr key={`${i.rule}:${i.path}`}>
              <td>{i.rule}</td>
              <td className="path-cell">{i.path}</td>
              <td>{formatBytes(i.sizeBytes)}</td>
              <td>{i.willDelete ? l.willDelete : l.skip}</td>
              <td>{i.skipReason ?? ''}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
}

function RunItems(props: { runId: string }): ReactNode {
  const { client } = useSession();
  const q = useInfiniteQuery({
    queryKey: ['cleanup', 'run-items', props.runId],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) =>
      client.get<Page<CleanupItemRecord>>(
        `/cleanup/runs/${encodeURIComponent(props.runId)}/items`,
        {
          limit: 50,
          cursor: pageParam,
        },
      ),
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
  const items = q.data?.pages.flatMap((p) => p.items) ?? [];
  if (q.isLoading) return <Skeleton lines={2} onRetry={() => void q.refetch()} />;
  if (q.isError) return <ErrorState error={q.error} onRetry={() => void q.refetch()} />;
  return (
    <>
      <ul className="plain">
        {items.map((i) => (
          <li key={i.id}>
            <strong>{l.itemState[i.state] ?? i.state}</strong> <code>{i.path}</code>{' '}
            <span className="muted">
              {formatBytes(i.sizeBytes)}
              {i.reason ? ` · ${i.reason}` : ''}
              {i.approvedBy ? ` · ${l.approver} ${i.approvedBy}` : ''}
            </span>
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

function History(): ReactNode {
  const { client } = useSession();
  const [open, setOpen] = useState<string | null>(null);
  const q = useInfiniteQuery({
    queryKey: ['cleanup', 'runs'],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) =>
      client.get<Page<CleanupRunRecord>>('/cleanup/runs', { limit: 20, cursor: pageParam }),
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
  const runs = q.data?.pages.flatMap((p) => p.items) ?? [];
  if (q.isLoading) return <Skeleton lines={3} onRetry={() => void q.refetch()} />;
  if (q.isError) return <ErrorState error={q.error} onRetry={() => void q.refetch()} />;
  if (runs.length === 0) return <EmptyState message={l.historyEmpty} />;
  return (
    <>
      <ul className="plain cleanup-runs">
        {runs.map((r) => (
          <li key={r.id}>
            <button
              type="button"
              className="btn"
              aria-expanded={open === r.id}
              onClick={() => setOpen(open === r.id ? null : r.id)}
            >
              {formatDateTime(r.startedAt)} · {l.trigger[r.triggerKind] ?? r.triggerKind} ·{' '}
              {r.startFreeGb ?? '—'}→{r.endFreeGb ?? '—'}GB · {formatBytes(r.freedBytes)} ·{' '}
              {r.result ? (l.runResult[r.result] ?? r.result) : l.runPending}
            </button>
            {open === r.id ? <RunItems runId={r.id} /> : null}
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

export function CleanupPage(): ReactNode {
  const { client } = useSession();
  const qc = useQueryClient();
  const toast = useToast();
  const [tab, setTab] = useState<Tab>('candidates');
  const [confirmRun, setConfirmRun] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const status = useQuery({
    queryKey: ['cleanup', 'status'],
    queryFn: () => client.get<CleanupStatus>('/cleanup/status'),
  });
  const s = status.data;

  const run = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      await client.post('/cleanup/runs', {}, { idempotency: true });
      toast.success(l.runStarted);
      void qc.invalidateQueries({ queryKey: ['cleanup'] });
    } catch (e) {
      setError(
        isApiError(e) && e.code === 'cleanup_running'
          ? l.running
          : e instanceof Error
            ? e.message
            : ko.states.networkError,
      );
    } finally {
      setBusy(false);
      setConfirmRun(false);
    }
  };

  return (
    <section className="page cleanup">
      <div className="page-head">
        <h1>{l.title}</h1>
      </div>
      <SystemTabs />
      {s && s.rootd !== 'ok' ? <p className="notice notice-warn">{l.rootdMissing}</p> : null}
      {status.isError ? (
        <ErrorState error={status.error} onRetry={() => void status.refetch()} />
      ) : null}
      {s ? (
        <p className="cleanup-summary">
          <strong>{l.free(s.freeGb === null ? '—' : `${s.freeGb}GB`)}</strong> ·{' '}
          {l.startTarget(s.startGb, s.targetGb)} ·{' '}
          {s.lastRun
            ? l.lastRun(formatDateTime(s.lastRun.startedAt), formatBytes(s.lastRun.freedBytes))
            : l.noLastRun}{' '}
          <button
            type="button"
            className="btn"
            disabled={busy || s.currentRun !== null}
            onClick={() => setConfirmRun(true)}
          >
            {l.runNow}
          </button>
        </p>
      ) : null}
      {error ? (
        <p className="field-error" role="alert">
          {error}
        </p>
      ) : null}
      <div role="tablist" className="tabs" aria-label={l.title}>
        {(['candidates', 'preview', 'history'] as Tab[]).map((t) => (
          <button
            key={t}
            type="button"
            role="tab"
            aria-selected={tab === t}
            className={`btn${tab === t ? ' btn-primary' : ''}`}
            onClick={() => setTab(t)}
          >
            {t === 'candidates' && s ? l.candidatesCount(s.candidates.count) : l.tabs[t]}
          </button>
        ))}
      </div>
      <div role="tabpanel">
        {tab === 'candidates' ? <Candidates /> : null}
        {tab === 'preview' ? <Preview /> : null}
        {tab === 'history' ? <History /> : null}
      </div>
      {confirmRun ? (
        <ConfirmDialog
          title={l.runNow}
          impact={s && !s.autoDelete ? l.runAutoOff : l.runConfirm}
          confirmLabel={l.runNow}
          busy={busy}
          onConfirm={() => void run()}
          onClose={() => setConfirmRun(false)}
        />
      ) : null}
    </section>
  );
}
