import { useEffect, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { newIdempotencyKey } from '../api/client';
import { isApiError } from '../api/errors';
import { qk } from '../api/query-keys';
import type { Ticket } from '../api/types';
import { loadDraft, removeDraft, useDraft } from '../app/drafts';
import { useSession } from '../auth/session';
import { EmptyState, ErrorState, Skeleton } from '../components/states';
import { useToast } from '../components/Toast';
import { ko } from '../messages/ko';
import { useProjectScope } from './common';
import { changeRequestLink, specUrl, type EditResult, type SpecFile } from './spec-model';

// 13 5.14절 spec 편집(S-15): PC는 원문·미리보기 좌우, 모바일은 "편집|미리보기" 탭.
// 변경 요약(1~60자) 필수. `edit_conflict`면 내 내용과 현재 내용을 보여 주고 덮어쓰기는 없다.

const l = ko.spec;

interface Conflict {
  path: string;
  blobSha: string | null;
  content: string;
}

function readConflict(e: unknown): Conflict | null {
  if (!isApiError(e) || e.code !== 'edit_conflict' || !e.current) return null;
  const c = e.current as Partial<Conflict>;
  return typeof c.content === 'string'
    ? { path: String(c.path ?? ''), blobSha: c.blobSha ?? null, content: c.content }
    : null;
}

export function SpecEditPage(): ReactNode {
  const { t: ticketKey = '' } = useParams();
  const [sp] = useSearchParams();
  const path = sp.get('path') ?? '';
  const { client } = useSession();
  const qc = useQueryClient();
  const toast = useToast();
  const navigate = useNavigate();

  const scope = useProjectScope();
  const ticket = useQuery({
    queryKey: qk.ticket(ticketKey),
    queryFn: () => client.get<Ticket>(`/tickets/${encodeURIComponent(ticketKey)}`),
  });
  const projectId = ticket.data?.projectId;
  const slug = scope.projects.find((p) => p.id === projectId)?.slug ?? '';
  const file = useQuery({
    queryKey: ['spec', projectId, 'edit-file', ticketKey, path],
    queryFn: () =>
      client.get<SpecFile>(`/projects/${encodeURIComponent(projectId as string)}/spec/file`, {
        path,
        ref: ticketKey,
      }),
    enabled: !!projectId && path !== '',
    retry: false,
    refetchOnWindowFocus: false,
    staleTime: Infinity,
  });
  const notFound = isApiError(file.error) && file.error.code === 'not_found';

  const draftKey = `spec-edit:${ticketKey}:${path}`;
  const [text, setText] = useState<string | null>(null);
  const [baseBlob, setBaseBlob] = useState<string | null | undefined>(undefined);
  const [summary, setSummary] = useState('');
  const [tab, setTab] = useState<'edit' | 'preview'>('edit');
  const [busy, setBusy] = useState(false);
  const [conflict, setConflict] = useState<Conflict | null>(null);
  const [error, setError] = useState<string | null>(null);

  // 파일을 읽으면 편집을 시작한다. 새 문서(없는 경로)는 기준 blob이 null이다.
  useEffect(() => {
    if (baseBlob !== undefined) return;
    if (file.data) {
      setBaseBlob(file.data.document.blobSha);
      setText(loadDraft(draftKey) || file.data.content);
    } else if (notFound) {
      setBaseBlob(null);
      setText(loadDraft(draftKey));
    }
  }, [file.data, notFound, baseBlob, draftKey]);

  const draft = useDraft(draftKey, text ?? '');
  const ready = text !== null && baseBlob !== undefined;
  const n = [...summary.trim()].length;
  const dirty = ready && text !== (file.data?.content ?? '');
  const editable = file.data ? file.data.editable : notFound;

  const save = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    if (!ready || busy || n < 1 || n > 60) return;
    setBusy(true);
    setError(null);
    try {
      const form = new FormData();
      form.set('payload', JSON.stringify({ path, baseBlobSha: baseBlob, summary: summary.trim() }));
      form.set(
        'files',
        new Blob([text], { type: 'text/markdown' }),
        path.split('/').pop() ?? 'doc.md',
      );
      const r = await client.putForm<EditResult>(
        `/tickets/${encodeURIComponent(ticketKey)}/spec/file`,
        form,
        { idempotency: newIdempotencyKey() },
      );
      draft.clear();
      removeDraft(draftKey);
      toast.success(l.saved(r.version));
      if (r.expiredApprovalId) toast.success(l.expiredApproval);
      void qc.invalidateQueries({ queryKey: ['spec'] });
      void qc.invalidateQueries({ queryKey: qk.tickets });
      void navigate(specUrl(slug, { ref: ticketKey, path }));
    } catch (x) {
      const c = readConflict(x);
      if (c) setConflict(c);
      else if (isApiError(x) && x.code === 'dirty_worktree') setError(l.dirtyWorktree);
      else setError(x instanceof Error ? x.message : ko.states.networkError);
    } finally {
      setBusy(false);
    }
  };

  const copyMine = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(text ?? '');
      toast.success(l.copied);
    } catch {
      toast.error(ko.states.networkError);
    }
  };
  const reedit = (): void => {
    if (!conflict) return;
    removeDraft(draftKey);
    setBaseBlob(conflict.blobSha);
    setText(conflict.content);
    setConflict(null);
    void qc.invalidateQueries({ queryKey: ['spec', projectId, 'edit-file', ticketKey, path] });
  };

  if (path === '') return <EmptyState message={l.noDoc} />;
  if (ticket.isLoading || (file.isLoading && !notFound)) return <Skeleton lines={5} />;
  if (ticket.isError)
    return <ErrorState error={ticket.error} onRetry={() => void ticket.refetch()} />;
  if (file.isError && !notFound)
    return <ErrorState error={file.error} onRetry={() => void file.refetch()} />;

  if (!editable) {
    return (
      <section className="page spec-edit">
        <h1>{l.editTitle(path)}</h1>
        <div role="alert" className="notice notice-warn">
          <p>{file.data?.notEditableReason ?? l.editNotAllowed}</p>
          <Link className="btn" to={changeRequestLink(slug, path)}>
            {l.requestChange}
          </Link>
        </div>
      </section>
    );
  }

  return (
    <section className="page spec-edit">
      <div className="page-head">
        <h1>{l.editTitle(path)}</h1>
        {baseBlob === null ? <span className="badge">{l.newFile}</span> : null}
      </div>
      {conflict ? (
        <div role="alert" className="notice notice-warn spec-conflict">
          <strong>{l.editConflict}</strong>
          <div className="spec-conflict-cols">
            <div>
              <h2>{l.editConflictMine}</h2>
              <pre className="code-block">{text}</pre>
            </div>
            <div>
              <h2>{l.editConflictCurrent}</h2>
              <pre className="code-block">{conflict.content}</pre>
            </div>
          </div>
          <button type="button" className="btn" onClick={() => void copyMine()}>
            {l.copyMine}
          </button>{' '}
          <button type="button" className="btn btn-primary" onClick={reedit}>
            {l.reedit}
          </button>
        </div>
      ) : null}
      <form onSubmit={(e) => void save(e)} className="form">
        <div role="tablist" className="tabs spec-edit-tabs" aria-label={l.editTab}>
          {(['edit', 'preview'] as const).map((id) => (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={tab === id}
              className="tab"
              onClick={() => setTab(id)}
            >
              {id === 'edit' ? l.editTab : l.previewTab}
            </button>
          ))}
        </div>
        <div className={`spec-edit-panes tab-${tab}`}>
          <textarea
            aria-label={l.editTab}
            className="spec-editor"
            value={text ?? ''}
            spellCheck={false}
            onChange={(e) => setText(e.target.value)}
            hidden={tab !== 'edit'}
            data-pane="edit"
          />
          <div className="spec-preview" hidden={tab !== 'preview'} data-pane="preview">
            <p className="muted">{l.previewNote}</p>
            <pre className="code-block">{text}</pre>
          </div>
        </div>
        <label>
          {l.summary} <span className="muted">({l.summaryHelp})</span>
          <input value={summary} maxLength={120} onChange={(e) => setSummary(e.target.value)} />
        </label>
        {error ? (
          <p role="alert" className="error-text">
            {error}
          </p>
        ) : null}
        <div className="form-actions">
          <button
            type="submit"
            className="btn btn-primary"
            disabled={busy || !ready || n < 1 || n > 60 || !dirty}
          >
            {busy ? l.saving : l.save}
          </button>{' '}
          <Link className="btn" to={`/t/${encodeURIComponent(ticketKey)}`}>
            {ko.common.close}
          </Link>{' '}
          {dirty ? <span className="muted">{l.draftSaved}</span> : null}
        </div>
      </form>
    </section>
  );
}
