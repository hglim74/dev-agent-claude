import { useState } from 'react';
import type { FormEvent, KeyboardEvent, ReactNode } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { isMeetingRole, meetingRoleLabel } from '@devserver/shared';
import type { MeetingMessageRole } from '@devserver/shared';
import { qk } from '../api/query-keys';
import { isApiError } from '../api/errors';
import type {
  ApproveItemsResponse,
  ItemResult,
  MeetingActionItem,
  MeetingMessage,
  MeetingRoom,
  MeetingRoomList,
  MeetingSummaryView,
  SendMeetingMessageResponse,
} from '../api/types';
import { useSession } from '../auth/session';
import { EmptyState, ErrorState, Skeleton } from '../components/states';
import { ko } from '../messages/ko';
import { useProjectScope } from './common';

// 13 S-29 미팅룸 목록·S-30 미팅룸(23): 대화 스레드·발언 입력·action item 패널.

/** 권한 없음(403)은 별도 문구, 그 밖의 오류는 공통 오류 상태로 보인다. */
function MeetingError(props: { error: unknown; onRetry: () => void }): ReactNode {
  if (isApiError(props.error) && props.error.status === 403) {
    return (
      <div className="state state-error" role="alert">
        <p>{ko.meeting.forbidden}</p>
      </div>
    );
  }
  return <ErrorState error={props.error} onRetry={props.onRetry} />;
}

const base = (slug: string): string => `/p/${encodeURIComponent(slug)}/meetings`;

export function MeetingListPage(): ReactNode {
  const { client } = useSession();
  const scope = useProjectScope();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const [title, setTitle] = useState('');
  const slug = scope.slug ?? '';
  const q = useQuery({
    queryKey: qk.meetings(slug),
    enabled: scope.slug !== null,
    queryFn: () =>
      client.get<MeetingRoomList>(`/projects/${encodeURIComponent(slug)}/meetings`, {
        status: 'all',
      }),
  });
  const create = useMutation({
    mutationFn: () =>
      client.post<MeetingRoom>(
        `/projects/${encodeURIComponent(slug)}/meetings`,
        title.trim() ? { title: title.trim() } : {},
        { idempotency: true },
      ),
    onSuccess: (room) => {
      void qc.invalidateQueries({ queryKey: ['meeting'] });
      void navigate(`${base(slug)}/${encodeURIComponent(room.key)}`);
    },
  });
  const onSubmit = (e: FormEvent): void => {
    e.preventDefault();
    create.mutate();
  };
  const rooms = q.data?.items ?? [];
  const limit = q.data?.limits.openRooms;

  return (
    <section className="page meeting-list">
      <div className="page-head">
        <h1>{ko.meeting.list}</h1>
        {limit ? (
          <span className="muted">{ko.meeting.limitOpen(limit.count, limit.max)}</span>
        ) : null}
      </div>
      {scope.unknown ? (
        <EmptyState message={ko.states.notFoundItem} />
      ) : (
        <>
          <form className="meeting-new" onSubmit={onSubmit}>
            <div className="field">
              <label htmlFor="meeting-new-title">{ko.meeting.newRoomTitle}</label>
              <input
                id="meeting-new-title"
                type="text"
                value={title}
                maxLength={60}
                onChange={(e) => setTitle(e.target.value)}
              />
            </div>
            <button type="submit" className="btn btn-primary" disabled={create.isPending}>
              {ko.meeting.create}
            </button>
          </form>
          {create.isError ? <ErrorState error={create.error} /> : null}
          {q.isLoading || scope.loading ? (
            <Skeleton lines={4} onRetry={() => void q.refetch()} />
          ) : q.isError ? (
            <MeetingError error={q.error} onRetry={() => void q.refetch()} />
          ) : rooms.length === 0 ? (
            <EmptyState message={ko.meeting.empty} />
          ) : (
            <ul className="meeting-rooms">
              {rooms.map((r) => (
                <li key={r.id}>
                  <Link to={`${base(slug)}/${encodeURIComponent(r.key)}`}>
                    <strong>{r.key}</strong> {r.title}
                  </Link>{' '}
                  <span className="muted">
                    {r.status === 'open' ? ko.meeting.open : ko.meeting.closed}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </section>
  );
}

function speakerLabel(role: MeetingMessageRole): string {
  return isMeetingRole(role) ? meetingRoleLabel(role) : ko.meeting.roles[role];
}

function MessageStatus(props: { m: MeetingMessage }): ReactNode {
  const { m } = props;
  const who = speakerLabel(m.speaker);
  if (m.status === 'streaming')
    return (
      <span className="meeting-status" role="status">
        {ko.meeting.typing(who)}…
      </span>
    );
  if (m.status === 'pending') return <span className="meeting-status">{ko.meeting.waiting}</span>;
  if (m.status === 'failed')
    return <span className="meeting-status meeting-failed">{ko.meeting.failed}</span>;
  if (m.status === 'partial') return <span className="meeting-status">{ko.meeting.partial}</span>;
  return null;
}

function MessageList(props: { items: MeetingMessage[] }): ReactNode {
  if (props.items.length === 0) return <EmptyState message={ko.meeting.threadEmpty} />;
  return (
    <ol className="meeting-thread" aria-label={ko.meeting.thread}>
      {props.items.map((m) => (
        <li key={m.id} className={`meeting-msg meeting-role-${m.speaker}`}>
          <div className="meeting-msg-head">
            <strong>{speakerLabel(m.speaker)}</strong> <MessageStatus m={m} />
          </div>
          <p className="meeting-body">{m.body}</p>
        </li>
      ))}
    </ol>
  );
}

function ItemRow(props: {
  item: MeetingActionItem;
  slug: string;
  busy: boolean;
  result: ItemResult | undefined;
  onConfirm: (id: string, dup: boolean) => void;
  onDismiss: (id: string) => void;
  onRestore: (id: string) => void;
}): ReactNode {
  const { item: it, result } = props;
  return (
    <li className={`meeting-item meeting-item-${it.state}`}>
      <div>
        <strong>{it.title}</strong> <span className="muted">{ko.meeting.itemState[it.state]}</span>
      </div>
      {it.description ? <p className="meeting-body">{it.description}</p> : null}
      {it.state === 'linked' && it.ticketKey ? (
        <Link to={`/t/${encodeURIComponent(it.ticketKey)}`}>
          {ko.meeting.ticketLink(it.ticketKey)}
        </Link>
      ) : null}
      {it.lastError ? <p className="field-error">{it.lastError}</p> : null}
      {result?.result === 'needs_confirmation' && result.duplicateOf ? (
        <p role="alert">
          {ko.meeting.confirmDuplicate(result.duplicateOf.key)}{' '}
          <button
            type="button"
            className="btn btn-small"
            disabled={props.busy}
            onClick={() => props.onConfirm(it.id, true)}
          >
            {ko.meeting.confirmAnyway}
          </button>
        </p>
      ) : result && result.result !== 'created' && result.result !== 'needs_confirmation' ? (
        <p className="field-error" role="alert">
          {result.error?.message ?? result.errors[0]?.message ?? ko.meeting.itemFailed}
        </p>
      ) : null}
      <div className="btn-row">
        {it.state === 'candidate' ? (
          <>
            <button
              type="button"
              className="btn btn-primary"
              disabled={props.busy}
              onClick={() => props.onConfirm(it.id, false)}
            >
              {ko.meeting.confirm}
              <span className="sr-only"> {it.title}</span>
            </button>
            <button
              type="button"
              className="btn"
              disabled={props.busy}
              onClick={() => props.onDismiss(it.id)}
            >
              {ko.meeting.dismiss}
              <span className="sr-only"> {it.title}</span>
            </button>
          </>
        ) : null}
        {it.state === 'dismissed' ? (
          <button
            type="button"
            className="btn"
            disabled={props.busy}
            onClick={() => props.onRestore(it.id)}
          >
            {ko.meeting.restore}
            <span className="sr-only"> {it.title}</span>
          </button>
        ) : null}
      </div>
    </li>
  );
}

function SummaryPanel(props: {
  slug: string;
  meeting: string;
  room: MeetingRoom;
  highlight: string | null;
}): ReactNode {
  const { client } = useSession();
  const qc = useQueryClient();
  const root = `/projects/${encodeURIComponent(props.slug)}/meetings/${encodeURIComponent(props.meeting)}`;
  const [results, setResults] = useState<Record<string, ItemResult>>({});
  const q = useQuery({
    queryKey: qk.meetingSummary(props.slug, props.meeting),
    retry: false,
    queryFn: () => client.get<MeetingSummaryView>(`${root}/summaries/latest`),
  });
  const refresh = (): void => void qc.invalidateQueries({ queryKey: ['meeting'] });
  const summarize = useMutation({
    mutationFn: () => client.post(`${root}/summaries`, {}, { idempotency: true }),
    onSuccess: refresh,
  });
  const approve = useMutation({
    mutationFn: (v: { id: string; dup: boolean }) =>
      client.post<ApproveItemsResponse>(
        `${root}/items/approve`,
        { items: [{ itemId: v.id, ...(v.dup ? { confirmDuplicateTitle: true } : {}) }] },
        { idempotency: true },
      ),
    onSuccess: (res) => {
      setResults((prev) => ({
        ...prev,
        ...Object.fromEntries(res.results.map((r) => [r.itemId, r])),
      }));
      refresh();
    },
  });
  const dismiss = useMutation({
    mutationFn: (id: string) => client.post(`${root}/items/${encodeURIComponent(id)}/dismiss`, {}),
    onSuccess: refresh,
  });
  const restore = useMutation({
    mutationFn: (id: string) => client.post(`${root}/items/${encodeURIComponent(id)}/restore`, {}),
    onSuccess: refresh,
  });
  const busy = approve.isPending || dismiss.isPending || restore.isPending;
  const noSummary = isApiError(q.error) && q.error.status === 404;
  const s = q.data;

  return (
    <aside className="meeting-summary" aria-label={ko.meeting.summaryHeading}>
      <div className="btn-row">
        <h2>{ko.meeting.summaryHeading}</h2>
        {props.room.status === 'open' ? (
          <button
            type="button"
            className="btn"
            disabled={summarize.isPending}
            onClick={() => summarize.mutate()}
          >
            {summarize.isPending ? ko.meeting.summarizing : ko.meeting.summarize}
          </button>
        ) : null}
      </div>
      {summarize.isError ? <ErrorState error={summarize.error} /> : null}
      {approve.isError || dismiss.isError || restore.isError ? (
        <ErrorState error={approve.error ?? dismiss.error ?? restore.error} />
      ) : null}
      {q.isLoading ? (
        <Skeleton lines={3} />
      ) : noSummary ? (
        <EmptyState message={ko.meeting.summaryEmpty} />
      ) : q.isError ? (
        <MeetingError error={q.error} onRetry={() => void q.refetch()} />
      ) : s ? (
        <>
          <p className="muted">
            {ko.meeting.summaryVersion(s.version)}
            {s.stale ? ` · ${ko.meeting.summaryStale}` : ''}
          </p>
          {s.decisions.length > 0 ? (
            <section>
              <h3>{ko.meeting.decisions}</h3>
              <ul>
                {s.decisions.map((d, i) => (
                  <li key={i}>{d.text}</li>
                ))}
              </ul>
            </section>
          ) : null}
          {s.openIssues.length > 0 ? (
            <section>
              <h3>{ko.meeting.openIssues}</h3>
              <ul>
                {s.openIssues.map((d, i) => (
                  <li key={i}>{d.text}</li>
                ))}
              </ul>
            </section>
          ) : null}
          <section>
            <h3>{ko.meeting.items}</h3>
            {s.actionItems.length === 0 ? (
              <EmptyState message={ko.meeting.itemsEmpty} />
            ) : (
              <ul className="meeting-items">
                {s.actionItems.map((it) => (
                  <ItemRow
                    key={it.id}
                    item={it}
                    slug={props.slug}
                    busy={busy}
                    result={results[it.id]}
                    onConfirm={(id, dup) => approve.mutate({ id, dup })}
                    onDismiss={(id) => dismiss.mutate(id)}
                    onRestore={(id) => restore.mutate(id)}
                  />
                ))}
              </ul>
            )}
          </section>
        </>
      ) : null}
    </aside>
  );
}

export function MeetingRoomPage(): ReactNode {
  const { id = '' } = useParams();
  const [params] = useSearchParams();
  const { client } = useSession();
  const scope = useProjectScope();
  const qc = useQueryClient();
  const [body, setBody] = useState('');
  const slug = scope.slug ?? '';
  const root = `/projects/${encodeURIComponent(slug)}/meetings/${encodeURIComponent(id)}`;
  const room = useQuery({
    queryKey: qk.meeting(slug, id),
    enabled: scope.slug !== null,
    queryFn: () => client.get<MeetingRoom>(root),
  });
  const msgs = useQuery({
    queryKey: qk.meetingMessages(slug, id),
    enabled: scope.slug !== null && room.isSuccess,
    queryFn: () =>
      client.get<{ items: MeetingMessage[]; nextCursor: string | null }>(`${root}/messages`, {
        order: 'asc',
        limit: 200,
      }),
  });
  const send = useMutation({
    mutationFn: (text: string) =>
      client.post<SendMeetingMessageResponse>(
        `${root}/messages`,
        { body: text },
        { idempotency: true },
      ),
    onSuccess: () => {
      setBody('');
      void qc.invalidateQueries({ queryKey: ['meeting'] });
    },
  });
  const submit = (): void => {
    if (body.trim() && !send.isPending) send.mutate(body.trim());
  };
  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      submit();
    }
  };

  const items = msgs.data?.items ?? [];
  const r = room.data;
  const working = items.some((m) => m.status === 'streaming' || m.status === 'pending');

  return (
    <section className="page meeting-room">
      <div className="page-head">
        <Link to={scope.slug ? base(scope.slug) : '/projects'}>{ko.meeting.back}</Link>
        {r ? (
          <h1>
            {r.key} {r.title}
          </h1>
        ) : (
          <h1>{ko.meeting.roomTitle}</h1>
        )}
      </div>
      {scope.unknown ? (
        <EmptyState message={ko.states.notFoundItem} />
      ) : room.isLoading || scope.loading ? (
        <Skeleton lines={5} onRetry={() => void room.refetch()} />
      ) : room.isError || !r ? (
        <MeetingError error={room.error} onRetry={() => void room.refetch()} />
      ) : (
        <div className="meeting-layout">
          <div className="meeting-main">
            {working ? (
              <p className="meeting-status" role="status">
                {ko.meeting.typing('AI')}…
              </p>
            ) : null}
            {msgs.isLoading ? (
              <Skeleton lines={4} />
            ) : msgs.isError ? (
              <MeetingError error={msgs.error} onRetry={() => void msgs.refetch()} />
            ) : (
              <MessageList items={items} />
            )}
            {r.status === 'closed' ? (
              <p className="muted">{ko.meeting.closedNotice}</p>
            ) : (
              <form
                className="meeting-input"
                onSubmit={(e) => {
                  e.preventDefault();
                  submit();
                }}
              >
                <div className="field">
                  <label htmlFor="meeting-body">{ko.meeting.input}</label>
                  <textarea
                    id="meeting-body"
                    rows={3}
                    value={body}
                    maxLength={4000}
                    aria-describedby="meeting-body-hint"
                    onChange={(e) => setBody(e.target.value)}
                    onKeyDown={onKey}
                  />
                  <small id="meeting-body-hint" className="muted">
                    {ko.meeting.inputHint}
                  </small>
                </div>
                {send.isError ? (
                  <p className="field-error" role="alert">
                    {ko.meeting.sendFailed}
                  </p>
                ) : null}
                <button
                  type="submit"
                  className="btn btn-primary"
                  disabled={send.isPending || !body.trim()}
                >
                  {send.isPending ? ko.meeting.sending : ko.meeting.send}
                </button>
              </form>
            )}
          </div>
          <SummaryPanel slug={slug} meeting={id} room={r} highlight={params.get('item')} />
        </div>
      )}
    </section>
  );
}
