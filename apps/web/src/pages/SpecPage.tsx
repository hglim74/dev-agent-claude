import { useEffect, useMemo, useState } from 'react';
import type { FormEvent, MouseEvent, ReactNode } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { newIdempotencyKey } from '../api/client';
import { isApiError } from '../api/errors';
import { useSession } from '../auth/session';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { Dialog } from '../components/Dialog';
import { EmptyState, ErrorState, Skeleton } from '../components/states';
import { useToast } from '../components/Toast';
import { ko } from '../messages/ko';
import { TimeText, useNow, useProjectScope } from './common';
import {
  changeRequestLink,
  defaultDocument,
  groupTree,
  type SpecAnchor,
  type SpecDocument,
  type SpecFile,
  type SpecTree,
} from './spec-model';

// 13 5.14절 spec 문서(S-14): 트리·검색·렌더링·목차·검토 코멘트, 동기화·"현재 내용 승인"·"외부 변경 commit".

const l = ko.spec;
const STATUSES = ['draft', 'in_review', 'approved', 'deprecated'] as const;

export function StatusBadge(props: { doc: Pick<SpecDocument, 'approvalStatus'> }): ReactNode {
  const s = props.doc.approvalStatus;
  return s ? <span className={`badge spec-status spec-status-${s}`}>{l.status[s]}</span> : null;
}

function DocBadges(props: { doc: SpecDocument }): ReactNode {
  const d = props.doc;
  return (
    <>
      <StatusBadge doc={d} />
      {d.revisingTicketKeys.length > 0 ? (
        <span className="badge">{l.revisingBy(d.revisingTicketKeys)}</span>
      ) : null}
      {d.hasUncommitted ? <span className="badge badge-warn">{l.uncommitted}</span> : null}
      {d.defaultVersion ? <span className="badge">{l.newerVersion(d.defaultVersion)}</span> : null}
      {d.deletedAt !== null ? <span className="badge">{l.deleted}</span> : null}
    </>
  );
}

function TreeGroup(props: {
  label: string;
  docs: SpecDocument[];
  current: string | null;
  onOpen: (path: string) => void;
}): ReactNode {
  if (props.docs.length === 0) return null;
  return (
    <li>
      <strong>{props.label}</strong>
      <ul className="plain spec-tree-list">
        {props.docs.map((d) => (
          <li key={d.path}>
            <button
              type="button"
              className="spec-tree-item"
              aria-current={props.current === d.path ? 'page' : undefined}
              onClick={() => props.onOpen(d.path)}
            >
              <span className="spec-tree-name">{d.path}</span>
              {d.title ? <span className="muted"> {d.title}</span> : null}{' '}
              <span className="muted">{d.version}</span> <DocBadges doc={d} />
            </button>
          </li>
        ))}
      </ul>
    </li>
  );
}

function ExternalCommitDialog(props: {
  slug: string;
  paths: string[];
  onClose: () => void;
  onDone: () => void;
}): ReactNode {
  const { client } = useSession();
  const toast = useToast();
  const [picked, setPicked] = useState<string[]>(props.paths);
  const [summary, setSummary] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const n = [...summary.trim()].length;
  const submit = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    if (busy || n < 1 || n > 60 || picked.length === 0) return;
    setBusy(true);
    setErr(null);
    try {
      await client.post(
        `/projects/${encodeURIComponent(props.slug)}/spec/external-commit`,
        { paths: picked, summary: summary.trim() },
        { idempotency: true },
      );
      toast.success(l.externalCommitDone);
      props.onDone();
    } catch (x) {
      setErr(x instanceof Error ? x.message : ko.states.networkError);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog title={l.externalCommitTitle} onClose={props.onClose}>
      <form onSubmit={(e) => void submit(e)} className="form">
        <p className="muted">{l.externalCommitHelp}</p>
        <ul className="plain">
          {props.paths.map((p) => (
            <li key={p}>
              <label>
                <input
                  type="checkbox"
                  checked={picked.includes(p)}
                  onChange={(e) =>
                    setPicked((cur) =>
                      e.target.checked ? [...cur, p] : cur.filter((x) => x !== p),
                    )
                  }
                />{' '}
                <code>{p}</code>
              </label>
            </li>
          ))}
        </ul>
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
          <button
            type="submit"
            className="btn btn-primary"
            disabled={busy || n < 1 || n > 60 || picked.length === 0}
          >
            {l.externalCommit}
          </button>
        </div>
      </form>
    </Dialog>
  );
}

function CommentsPanel(props: {
  file: SpecFile;
  slug: string;
  refKey: string;
  onChanged: () => void;
}): ReactNode {
  const { client } = useSession();
  const toast = useToast();
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [body, setBody] = useState('');
  const [busy, setBusy] = useState(false);
  const onDefault = props.refKey === 'default';
  const lines = props.file.content.split('\n');

  const toggle = async (a: SpecAnchor): Promise<void> => {
    try {
      await client.post(
        `/comments/${encodeURIComponent(a.commentId)}/${a.resolvedAt ? 'unresolve' : 'resolve'}`,
      );
      props.onChanged();
    } catch (x) {
      toast.error(x instanceof Error ? x.message : ko.states.networkError);
    }
  };
  const post = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    const a = Number(from);
    const b = Number(to || from);
    if (busy || !body.trim() || !Number.isInteger(a) || a < 1 || b < a || b > lines.length) return;
    setBusy(true);
    try {
      await client.post(
        `/tickets/${encodeURIComponent(props.refKey)}/comments`,
        {
          body: body.trim(),
          anchor: {
            path: props.file.document.path,
            commitSha: props.file.commitSha,
            lineStart: a,
            lineEnd: b,
            quote: lines
              .slice(a - 1, b)
              .join('\n')
              .slice(0, 500),
          },
        },
        { idempotency: newIdempotencyKey() },
      );
      toast.success(l.commentPosted);
      setBody('');
      setFrom('');
      setTo('');
      props.onChanged();
    } catch (x) {
      toast.error(x instanceof Error ? x.message : ko.states.networkError);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section aria-label={l.comments} className="spec-comments">
      <h2>{l.comments}</h2>
      {props.file.anchors.length === 0 ? <p className="muted">{l.commentsEmpty}</p> : null}
      <ul className="plain">
        {props.file.anchors.map((a) => (
          <li key={a.commentId} className={a.resolvedAt ? 'spec-comment resolved' : 'spec-comment'}>
            <strong>
              {a.lineStart !== null
                ? l.commentRange(a.lineStart, a.lineEnd ?? a.lineStart)
                : (a.heading ?? '')}
            </strong>{' '}
            {a.stale ? <span className="badge">{l.staleAnchor}</span> : null}{' '}
            {a.resolvedAt ? <span className="badge">{l.resolved}</span> : null}
            {a.quote ? <blockquote className="muted">{a.quote}</blockquote> : null}
            <p>{a.body}</p>
            <button type="button" className="btn btn-small" onClick={() => void toggle(a)}>
              {a.resolvedAt ? l.unresolve : l.resolve}
            </button>
          </li>
        ))}
      </ul>
      {onDefault ? (
        <p className="muted">{l.commentOnDefault}</p>
      ) : (
        <form onSubmit={(e) => void post(e)} className="form">
          <label>
            {l.lineStart}
            <input inputMode="numeric" value={from} onChange={(e) => setFrom(e.target.value)} />
          </label>
          <label>
            {l.lineEnd}
            <input inputMode="numeric" value={to} onChange={(e) => setTo(e.target.value)} />
          </label>
          <label>
            {l.commentBody}
            <textarea value={body} onChange={(e) => setBody(e.target.value)} rows={3} />
          </label>
          <button type="submit" className="btn" disabled={busy || !body.trim() || !from}>
            {l.addComment}
          </button>
        </form>
      )}
    </section>
  );
}

function DocumentView(props: {
  slug: string;
  refKey: string;
  path: string;
  tree: SpecTree;
  onOpen: (path: string) => void;
}): ReactNode {
  const { client } = useSession();
  const qc = useQueryClient();
  const toast = useToast();
  const navigate = useNavigate();
  const [approving, setApproving] = useState(false);
  const base = `/projects/${encodeURIComponent(props.slug)}/spec`;
  const q = useQuery({
    queryKey: ['spec', props.slug, 'file', props.refKey, props.path],
    queryFn: () =>
      client.get<SpecFile>(`${base}/file`, { path: props.path, ref: props.refKey, render: true }),
    retry: false,
  });
  const invalidate = (): void => void qc.invalidateQueries({ queryKey: ['spec', props.slug] });

  const approve = useMutation({
    mutationFn: (f: SpecFile) =>
      client.post(
        `${base}/approve-current`,
        { path: f.document.path, blobSha: f.document.blobSha },
        { idempotency: true },
      ),
    onSuccess: () => {
      toast.success(l.approveCurrentDone);
      setApproving(false);
      invalidate();
    },
    onError: (e) => {
      toast.error(e instanceof Error ? e.message : ko.states.networkError);
      setApproving(false);
      invalidate();
    },
  });

  if (q.isLoading) return <Skeleton lines={4} />;
  if (q.isError) {
    const e = q.error;
    if (isApiError(e) && e.code === 'file_too_large') {
      return (
        <div role="alert" className="notice notice-warn">
          <p>{l.tooLarge}</p>
          <a
            className="btn"
            href={client.url(`/projects/${encodeURIComponent(props.slug)}/spec/raw`, {
              path: props.path,
              ref: props.refKey,
            })}
          >
            {l.downloadRaw}
          </a>
        </div>
      );
    }
    if (isApiError(e) && e.code === 'not_found') return <EmptyState message={l.notFound} />;
    return <ErrorState error={e} onRetry={() => void q.refetch()} />;
  }
  const f = q.data;
  if (!f) return null;
  const doc = f.document;
  const onDefault = props.refKey === 'default';
  const click = (e: MouseEvent): void => {
    const t = (e.target as HTMLElement).closest<HTMLElement>('[data-spec-path]');
    if (t?.dataset['specPath'] && t.tagName === 'A') {
      e.preventDefault();
      props.onOpen(t.dataset['specPath']);
    }
  };
  const canApproveCurrent =
    onDefault && doc.approvalStatus === 'draft' && doc.category === 'spec' && doc.blobSha !== null;

  return (
    <article className="spec-doc">
      <header className="spec-doc-head">
        <h2>
          {doc.title ?? doc.path} <span className="muted">{doc.version}</span>{' '}
          <DocBadges doc={doc} />
        </h2>
        <div className="spec-actions">
          {f.editable && !onDefault ? (
            <Link
              className="btn btn-primary"
              to={`/t/${encodeURIComponent(props.refKey)}/spec/edit?path=${encodeURIComponent(doc.path)}`}
            >
              {l.edit}
            </Link>
          ) : (
            <>
              <Link className="btn" to={changeRequestLink(props.slug, doc.path)}>
                {l.requestChange}
              </Link>
              {f.notEditableReason ? <span className="muted"> {f.notEditableReason}</span> : null}
            </>
          )}{' '}
          <Link
            className="btn"
            to={`/p/${encodeURIComponent(props.slug)}/spec/history?path=${encodeURIComponent(doc.path)}${
              onDefault ? '' : `&ref=${encodeURIComponent(props.refKey)}`
            }`}
          >
            {l.history}
          </Link>{' '}
          <a
            className="btn"
            href={client.url(`${base}/raw`, { path: doc.path, ref: props.refKey })}
          >
            {l.downloadRaw}
          </a>{' '}
          {canApproveCurrent ? (
            <button type="button" className="btn" onClick={() => setApproving(true)}>
              {l.approveCurrent}
            </button>
          ) : null}
          {doc.hasUncommitted ? (
            <button type="button" className="btn" onClick={() => void navigate('?commit=1')}>
              {l.externalCommit}
            </button>
          ) : null}
        </div>
      </header>
      <div className="spec-doc-body">
        {f.rendered ? (
          // 서버가 원시 HTML을 이스케이프하고 위험한 링크·외부 이미지를 막은 결과다(06 4.2절, ST-2).
          <div
            className="markdown"
            onClick={click}
            dangerouslySetInnerHTML={{ __html: f.rendered.html }}
          />
        ) : (
          <pre className="code-block">{f.content}</pre>
        )}
        <aside className="spec-side">
          {f.rendered && f.rendered.toc.length > 0 ? (
            <nav aria-label={l.toc}>
              <h2>{l.toc}</h2>
              <ul className="plain">
                {f.rendered.toc.map((t) => (
                  <li key={t.id} style={{ paddingInlineStart: `${(t.level - 1) * 0.75}rem` }}>
                    <a href={`#${t.id}`}>{t.text}</a>
                  </li>
                ))}
              </ul>
            </nav>
          ) : null}
          <CommentsPanel file={f} slug={props.slug} refKey={props.refKey} onChanged={invalidate} />
        </aside>
      </div>
      {approving ? (
        <ConfirmDialog
          title={l.approveCurrentTitle}
          impact={l.approveCurrentImpact(doc.path)}
          confirmLabel={l.approveCurrent}
          busy={approve.isPending}
          onConfirm={() => approve.mutate(f)}
          onClose={() => setApproving(false)}
        />
      ) : null}
    </article>
  );
}

export function SpecPage(): ReactNode {
  const { client } = useSession();
  const scope = useProjectScope();
  const qc = useQueryClient();
  const toast = useToast();
  const now = useNow();
  const [sp, setSp] = useSearchParams();
  const [term, setTerm] = useState(sp.get('q') ?? '');
  const [commitOpen, setCommitOpen] = useState(false);
  const slug = scope.slug ?? '';
  const refKey = sp.get('ref') ?? 'default';
  const status = sp.get('status') ?? '';
  const deprecated = sp.get('deprecated') === '1';
  const q = sp.get('q') ?? '';
  const base = `/projects/${encodeURIComponent(slug)}/spec`;

  const update = (patch: Record<string, string | null>): void => {
    const next = new URLSearchParams(sp);
    for (const [k, v] of Object.entries(patch)) {
      if (v === null || v === '') next.delete(k);
      else next.set(k, v);
    }
    setSp(next, { replace: true });
  };

  const branches = useQuery({
    queryKey: ['spec', slug, 'branches'],
    queryFn: () =>
      client.get<{ items: Array<{ ref: string; ticketKey: string | null; title: string }> }>(
        `${base}/branches`,
      ),
    enabled: slug !== '',
  });
  const tree = useQuery({
    queryKey: ['spec', slug, 'tree', refKey, status, deprecated],
    queryFn: () =>
      client.get<SpecTree>(`${base}/tree`, {
        ref: refKey,
        approvalStatus: status ? [status] : undefined,
        includeDeprecated: deprecated || undefined,
      }),
    enabled: slug !== '',
  });
  const search = useQuery({
    queryKey: ['spec', slug, 'search', refKey, q],
    queryFn: () =>
      client.get<{
        items: Array<{ path: string; title: string | null; line: number; snippet: string }>;
      }>(`${base}/search`, { q, ref: refKey }),
    enabled: slug !== '' && [...q].length >= 2,
  });

  const items = tree.data?.items ?? [];
  const path = sp.get('path') ?? defaultDocument(items);
  const groups = useMemo(() => groupTree(items), [items]);
  const dirty = items.filter((d) => d.hasUncommitted).map((d) => d.path);

  useEffect(() => {
    if (sp.get('commit') === '1') {
      setCommitOpen(true);
      update({ commit: null });
    }
  }, [sp]);

  const sync = useMutation({
    mutationFn: () =>
      client.post<{ newRevisionCount: number; uncommitted: string[]; rebuilt: boolean }>(
        `${base}/sync`,
      ),
    onSuccess: (r) => {
      toast.success(l.syncDone(r.newRevisionCount, r.uncommitted.length));
      if (r.rebuilt) toast.error(l.syncRebuilt);
      void qc.invalidateQueries({ queryKey: ['spec', slug] });
    },
    onError: (e) => {
      toast.error(e instanceof Error ? e.message : ko.states.networkError);
      void qc.invalidateQueries({ queryKey: ['spec', slug] });
    },
  });

  if (scope.loading) return <Skeleton lines={3} />;
  if (scope.unknown || !scope.slug) {
    return <EmptyState message={ko.states.notFoundItem} />;
  }

  const open = (p: string): void => update({ path: p });
  const submitSearch = (e: FormEvent): void => {
    e.preventDefault();
    update({ q: term.trim() });
  };

  return (
    <section className="page spec-page">
      <div className="page-head">
        <h1>{l.title}</h1>
      </div>
      <div className="spec-toolbar">
        <label>
          {l.branch}{' '}
          <select
            value={refKey}
            onChange={(e) =>
              update({ ref: e.target.value === 'default' ? null : e.target.value, path: null })
            }
          >
            {(
              branches.data?.items ?? [{ ref: 'default', ticketKey: null, title: l.defaultBranch }]
            ).map((b) => (
              <option key={b.ref} value={b.ref}>
                {b.ticketKey ? `${b.ticketKey} ${b.title}` : b.title}
              </option>
            ))}
          </select>
        </label>
        <form onSubmit={submitSearch} role="search" className="spec-search">
          <input
            aria-label={l.search}
            placeholder={l.searchPlaceholder}
            value={term}
            onChange={(e) => setTerm(e.target.value)}
          />{' '}
          <button type="submit" className="btn">
            {l.search}
          </button>
        </form>
        <label>
          {l.statusFilter}{' '}
          <select value={status} onChange={(e) => update({ status: e.target.value })}>
            <option value="">{l.allStatus}</option>
            {STATUSES.map((s) => (
              <option key={s} value={s}>
                {l.status[s]}
              </option>
            ))}
          </select>
        </label>
        <label>
          <input
            type="checkbox"
            checked={deprecated}
            onChange={(e) => update({ deprecated: e.target.checked ? '1' : null })}
          />{' '}
          {l.includeDeprecated}
        </label>
        <span className="muted">
          {tree.data?.syncedAt ? l.syncedAt('') : l.syncNever}
          {tree.data?.syncedAt ? <TimeText at={tree.data.syncedAt} now={now} /> : null}
        </span>
        <button
          type="button"
          className="btn"
          disabled={sync.isPending}
          onClick={() => sync.mutate()}
        >
          {sync.isPending ? l.syncing : l.syncNow}
        </button>
        {dirty.length > 0 && refKey === 'default' ? (
          <button type="button" className="btn" onClick={() => setCommitOpen(true)}>
            {l.externalCommit}
          </button>
        ) : null}
      </div>
      {tree.data?.syncError ? (
        <div role="alert" className="notice notice-warn">
          {l.syncFailed(tree.data.syncError)}
        </div>
      ) : null}
      <div className="spec-layout">
        <nav aria-label={l.treeLabel} className="spec-tree">
          {tree.isLoading ? (
            <Skeleton lines={5} />
          ) : tree.isError ? (
            <ErrorState error={tree.error} onRetry={() => void tree.refetch()} />
          ) : items.length === 0 ? (
            <EmptyState message={l.emptyTree} />
          ) : (
            <ul className="plain">
              <TreeGroup label={l.groupSpec} docs={groups.spec} current={path} onOpen={open} />
              <TreeGroup label={l.groupGuide} docs={groups.guide} current={path} onOpen={open} />
            </ul>
          )}
          {[...q].length >= 2 ? (
            <ul className="plain spec-results" aria-label={l.search}>
              {(search.data?.items ?? []).map((r, i) => (
                <li key={`${r.path}:${r.line}:${i}`}>
                  <button type="button" className="btn-link" onClick={() => open(r.path)}>
                    {r.path}
                    {r.line > 0 ? `:${r.line}` : ''}
                  </button>{' '}
                  <span className="muted">{r.snippet}</span>
                </li>
              ))}
            </ul>
          ) : null}
        </nav>
        <div className="spec-main">
          {path && tree.data ? (
            <DocumentView
              key={`${refKey}:${path}`}
              slug={slug}
              refKey={refKey}
              path={path}
              tree={tree.data}
              onOpen={open}
            />
          ) : tree.data ? (
            <EmptyState message={l.noDoc} />
          ) : null}
        </div>
      </div>
      {commitOpen ? (
        <ExternalCommitDialog
          slug={slug}
          paths={dirty}
          onClose={() => setCommitOpen(false)}
          onDone={() => {
            setCommitOpen(false);
            void qc.invalidateQueries({ queryKey: ['spec', slug] });
          }}
        />
      ) : null}
    </section>
  );
}
