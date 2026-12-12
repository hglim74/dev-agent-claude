import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Link } from 'react-router';
import { useInfiniteQuery, useQueryClient } from '@tanstack/react-query';
import { personaLabel } from '@devserver/shared';
import { isApiError } from '../api/errors';
import { qk } from '../api/query-keys';
import type { Page, Ticket, TicketComment } from '../api/types';
import { useSession } from '../auth/session';
import { useDraft, loadDraft } from '../app/drafts';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { ConflictNotice } from '../components/ConflictNotice';
import { EmptyState, ErrorState, Skeleton } from '../components/states';
import { useToast } from '../components/Toast';
import { ko } from '../messages/ko';
import { TimeText, useNow } from './common';
import { foldProgress, hasOpenQuestion, isEditableComment } from './ticket-detail-model';

// 13 5.7절 타임라인·코멘트·답변 입력.

const AUTHOR_ICON = { admin: '👤', ai: '🤖', system: '⚙' } as const;

function authorName(c: TicketComment): string {
  if (c.author === 'ai')
    return c.persona ? ko.ticketDetail.aiWith(personaLabel(c.persona)) : ko.ticketDetail.authors.ai;
  return ko.ticketDetail.authors[c.author];
}

function CommentItem(props: {
  c: TicketComment;
  ticket: Ticket;
  now: number;
  onPickOption: (decisionId: string, no: number, text: string) => void;
  onEdited: () => void;
}): ReactNode {
  const { c, ticket } = props;
  const { client } = useSession();
  const toast = useToast();
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(c.body);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const decision =
    c.kind === 'question' && ticket.openDecision && ticket.openDecision.questionCommentId === c.id
      ? ticket.openDecision
      : null;
  const open = decision?.state === 'open' ? decision : null;
  const log = c.runId ? `/runs/${encodeURIComponent(c.runId)}` : null;

  const save = async (): Promise<void> => {
    setError(null);
    try {
      await client.patch(
        `/comments/${encodeURIComponent(c.id)}`,
        { body: text },
        { ifMatch: c.etag },
      );
      setEditing(false);
      props.onEdited();
    } catch (e) {
      setError(e);
    }
  };
  const remove = async (): Promise<void> => {
    try {
      await client.delete(`/comments/${encodeURIComponent(c.id)}`);
      setConfirmDelete(false);
      props.onEdited();
    } catch (e) {
      setConfirmDelete(false);
      setError(e);
      toast.error(isApiError(e) ? e.message : ko.states.networkError);
    }
  };

  return (
    <li className={`comment comment-${c.author} comment-${c.kind}`} data-comment={c.id}>
      <div className="comment-head">
        <span aria-hidden="true">{AUTHOR_ICON[c.author]}</span> <strong>{authorName(c)}</strong>{' '}
        <TimeText at={c.createdAt} now={props.now} />
        {c.editedAt ? <span className="muted"> {ko.ticketDetail.editedMark}</span> : null}
        {c.kind === 'question' ? (
          <span className="badge badge-answer">❓ {ko.ticketDetail.question}</span>
        ) : null}
        {isEditableComment(c) && !editing ? (
          <span className="comment-tools">
            <button
              type="button"
              className="btn btn-small btn-link"
              onClick={() => setEditing(true)}
            >
              {ko.ticketDetail.edit}
            </button>
            <button
              type="button"
              className="btn btn-small btn-link"
              onClick={() => setConfirmDelete(true)}
            >
              {ko.ticketDetail.delete}
            </button>
          </span>
        ) : null}
      </div>
      {c.deletedAt ? (
        <p className="muted">{ko.ticketDetail.deletedMark}</p>
      ) : editing ? (
        <div>
          <label className="sr-only" htmlFor={`edit-${c.id}`}>
            {ko.ticketDetail.edit}
          </label>
          <textarea
            id={`edit-${c.id}`}
            rows={3}
            value={text}
            onChange={(e) => setText(e.target.value)}
          />
          <button type="button" className="btn btn-small btn-primary" onClick={() => void save()}>
            {ko.ticketDetail.saveEdit}
          </button>
          <button type="button" className="btn btn-small" onClick={() => setEditing(false)}>
            {ko.common.cancel}
          </button>
        </div>
      ) : (
        <p className="comment-body">{c.body}</p>
      )}
      {c.attachments.length > 0 ? (
        <ul className="file-list">
          {c.attachments
            .filter((a) => !a.deletedAt)
            .map((a) => (
              <li key={a.id}>
                <a href={`/api/v1/attachments/${encodeURIComponent(a.id)}/content`}>{a.fileName}</a>
              </li>
            ))}
        </ul>
      ) : null}
      {open ? (
        <div className="decision-options" role="group" aria-label={ko.ticketDetail.question}>
          {open.options.map((o) => (
            <button
              key={o.no}
              type="button"
              className="btn"
              onClick={() => props.onPickOption(open.id, o.no, o.text)}
            >
              {ko.ticketDetail.optionLabel(o.no, o.text, o.recommended)}
            </button>
          ))}
        </div>
      ) : null}
      {c.kind === 'error' ? (
        <div className="comment-actions">
          {log ? (
            <Link className="btn btn-small" to={log}>
              {ko.ticketDetail.errorLog}
            </Link>
          ) : null}
        </div>
      ) : null}
      {error ? (
        isApiError(error) && error.isConflict ? (
          <ConflictNotice error={error} onRecheck={props.onEdited} />
        ) : (
          <ErrorState error={error} />
        )
      ) : null}
      {confirmDelete ? (
        <ConfirmDialog
          title={ko.ticketDetail.deleteTitle}
          impact={ko.ticketDetail.deleteConfirm}
          confirmLabel={ko.ticketDetail.delete}
          danger
          onConfirm={() => void remove()}
          onClose={() => setConfirmDelete(false)}
        />
      ) : null}
    </li>
  );
}

export function TimelinePanel(props: { ticket: Ticket }): ReactNode {
  const { ticket } = props;
  const { client } = useSession();
  const qc = useQueryClient();
  const toast = useToast();
  const now = useNow();
  const key = ticket.key;
  const draftKey = `comment:${key}`;
  const [text, setText] = useState(() => loadDraft(draftKey));
  const [files, setFiles] = useState<File[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [localError, setLocalError] = useState<string | null>(null);
  const [pending, setPending] = useState<{ id: string; no: number; text: string } | null>(null);
  const [unfolded, setUnfolded] = useState<Set<string>>(new Set());
  const [newCount, setNewCount] = useState(0);
  const endRef = useRef<HTMLDivElement>(null);
  const seen = useRef<number | null>(null);
  const draft = useDraft(draftKey, text);

  const q = useInfiniteQuery({
    queryKey: qk.comments(key),
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) =>
      client.get<Page<TicketComment>>(`/tickets/${encodeURIComponent(key)}/comments`, {
        order: 'desc',
        limit: 50,
        cursor: pageParam,
      }),
    getNextPageParam: (l) => l.nextCursor ?? undefined,
  });
  const comments = (q.data?.pages.flatMap((p) => p.items) ?? [])
    .slice()
    .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));

  // 새 코멘트가 화면 밖에 도착하면 버튼만 띄우고 스크롤은 옮기지 않는다.
  useEffect(() => {
    if (q.isLoading) return;
    if (seen.current === null) {
      seen.current = comments.length;
      return;
    }
    const added = comments.length - seen.current;
    seen.current = comments.length;
    if (added <= 0) return;
    const el = endRef.current;
    const rect = el?.getBoundingClientRect();
    const visible = rect ? rect.top <= window.innerHeight : true;
    if (!visible) setNewCount((n) => n + added);
  }, [comments.length, q.isLoading]);

  const refresh = (): void => {
    void qc.invalidateQueries({ queryKey: qk.comments(key) });
    void qc.invalidateQueries({ queryKey: qk.ticket(key) });
  };

  const openQuestion = hasOpenQuestion(ticket) ? ticket.openDecision : null;

  const send = async (
    mode: 'answer' | 'note',
    option?: { id: string; no: number },
  ): Promise<void> => {
    if (busy) return;
    const body = text.trim();
    if (mode === 'note' && !body) return setLocalError(ko.ticketDetail.commentRequired);
    if (mode === 'answer' && !option && !body) return setLocalError(ko.ticketDetail.answerRequired);
    setLocalError(null);
    setBusy(true);
    setError(null);
    try {
      if (mode === 'answer') {
        const id = option?.id ?? openQuestion!.id;
        const payload = option
          ? { selectedOption: option.no, ...(body ? { text: body } : {}) }
          : { text: body };
        const res = await postWithFiles<{ accepted: boolean }>(
          `/decisions/${encodeURIComponent(id)}/answer`,
          payload,
        );
        toast.success(res.accepted ? ko.ticketDetail.answerSent : ko.ticketDetail.alreadyAnswered);
      } else {
        await postWithFiles(`/tickets/${encodeURIComponent(key)}/comments`, { body });
        toast.success(ko.ticketDetail.commentSent);
      }
      setText('');
      setFiles([]);
      draft.clear();
      setPending(null);
      refresh();
    } catch (e) {
      setError(e);
      setPending(null);
    } finally {
      setBusy(false);
    }
  };

  const postWithFiles = <T,>(path: string, payload: unknown): Promise<T> => {
    if (files.length === 0) return client.post<T>(path, payload, { idempotency: true });
    const form = new FormData();
    form.append('payload', JSON.stringify(payload));
    for (const f of files) form.append('files', f);
    return client.postForm<T>(path, form, { idempotency: true });
  };

  const entries = foldProgress(comments);

  return (
    <div className="timeline">
      <div aria-live="polite" className="sr-only">
        {comments.length > 0 ? `${ko.ticketDetail.timeline} ${comments.length}` : ''}
      </div>
      {q.isLoading ? (
        <Skeleton lines={4} onRetry={() => void q.refetch()} />
      ) : q.isError && comments.length === 0 ? (
        <ErrorState error={q.error} onRetry={() => void q.refetch()} />
      ) : comments.length === 0 ? (
        <EmptyState message={ko.ticketDetail.tabEmpty} />
      ) : (
        <>
          {q.isError ? <ErrorState error={q.error} stale onRetry={() => void q.refetch()} /> : null}
          {q.hasNextPage ? (
            <button
              type="button"
              className="btn btn-block"
              disabled={q.isFetchingNextPage}
              onClick={() => void q.fetchNextPage()}
            >
              {ko.ticketDetail.loadOlder}
            </button>
          ) : null}
          <ol className="comment-list">
            {entries.map((en) =>
              en.kind === 'fold' ? (
                <li key={en.id} className="comment comment-fold">
                  {unfolded.has(en.id) ? (
                    <ol className="comment-list">
                      {en.comments.map((c) => (
                        <CommentItem
                          key={c.id}
                          c={c}
                          ticket={ticket}
                          now={now}
                          onPickOption={() => undefined}
                          onEdited={refresh}
                        />
                      ))}
                    </ol>
                  ) : (
                    <button
                      type="button"
                      className="btn btn-link"
                      onClick={() => setUnfolded(new Set(unfolded).add(en.id))}
                    >
                      {ko.ticketDetail.progressFold(en.comments.length)}
                    </button>
                  )}
                </li>
              ) : (
                <CommentItem
                  key={en.comment.id}
                  c={en.comment}
                  ticket={ticket}
                  now={now}
                  onPickOption={(id, no, t) => setPending({ id, no, text: t })}
                  onEdited={refresh}
                />
              ),
            )}
          </ol>
        </>
      )}
      <div ref={endRef} />
      {newCount > 0 ? (
        <button
          type="button"
          className="btn btn-primary new-comments"
          onClick={() => {
            setNewCount(0);
            endRef.current?.scrollIntoView?.({ block: 'end' });
          }}
        >
          {ko.ticketDetail.newComments(newCount)}
        </button>
      ) : null}

      <form
        className="composer"
        onSubmit={(e) => {
          e.preventDefault();
          void send(openQuestion ? 'answer' : 'note');
        }}
      >
        <label htmlFor="composer-text" className="sr-only">
          {ko.ticketDetail.composer}
        </label>
        <textarea
          id="composer-text"
          rows={3}
          value={text}
          placeholder={ko.ticketDetail.composerPlaceholder}
          onChange={(e) => setText(e.target.value)}
        />
        <label className="btn btn-small">
          📎 {ko.ticketDetail.attachFile}
          <input
            type="file"
            multiple
            className="sr-only"
            onChange={(e) => {
              setFiles([...files, ...Array.from(e.target.files ?? [])].slice(0, 10));
              e.target.value = '';
            }}
          />
        </label>
        {files.length > 0 ? (
          <span className="muted">{files.map((f) => f.name).join(', ')}</span>
        ) : null}
        {localError ? <p role="alert">{localError}</p> : null}
        {error ? (
          isApiError(error) && error.isConflict ? (
            <ConflictNotice error={error} onRecheck={refresh} />
          ) : (
            <ErrorState error={error} />
          )
        ) : null}
        <div className="composer-actions">
          {openQuestion ? (
            <button type="button" className="btn" disabled={busy} onClick={() => void send('note')}>
              {ko.ticketDetail.sendNote}
            </button>
          ) : null}
          <button type="submit" className="btn btn-primary" disabled={busy}>
            {busy
              ? ko.ticketDetail.sending
              : openQuestion
                ? ko.ticketDetail.sendAnswer
                : ko.ticketDetail.sendComment}
          </button>
        </div>
      </form>

      {pending ? (
        <ConfirmDialog
          title={ko.ticketDetail.confirmAnswerTitle}
          impact={ko.ticketDetail.confirmAnswerBody(`${pending.no}. ${pending.text}`)}
          confirmLabel={ko.ticketDetail.confirmSend}
          busy={busy}
          onConfirm={() => void send('answer', { id: pending.id, no: pending.no })}
          onClose={() => setPending(null)}
        />
      ) : null}
    </div>
  );
}
