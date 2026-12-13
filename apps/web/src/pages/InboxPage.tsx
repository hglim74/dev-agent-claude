import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { Link } from 'react-router';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { qk } from '../api/query-keys';
import type { AnswerResult, InboxItem } from '../api/types';
import { useSession } from '../auth/session';
import { GradeBadge, PriorityIcon } from '../components/badges';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { useToast } from '../components/Toast';
import { EmptyState, ErrorState, Skeleton } from '../components/states';
import { ko } from '../messages/ko';
import { useNow } from './common';

// 13 5.3절 내 응답 대기(S-03). 서버 순서(우선순위 → 오래 기다린 순)를 그대로 쓴다.

export const ANSWER_TEXT_MAX = 10_000;
export const ANSWER_NOTE_MAX = 2_000;

/** `3시간`·`20분` 같은 대기 시간 표기 */
export function waitedText(since: number | null, now: number): string {
  if (since === null) return '';
  const min = Math.max(0, Math.floor((now - since) / 60_000));
  return min < 60 ? `${min}분` : `${Math.floor(min / 60)}시간`;
}

function kindOf(item: InboxItem): 'answer' | 'approval' | 'action' | 'apply' {
  if (item.decision) return 'answer';
  if (item.approval) return item.approval.kind === 'apply' ? 'apply' : 'approval';
  if (item.ticket.waitingFor === 'answer') return 'answer';
  if (item.ticket.waitingFor === 'approval') return 'approval';
  if (item.ticket.applyState === 'approval_waiting') return 'apply';
  return 'action';
}

function AnswerForm(props: { item: InboxItem; onDone: () => void }): ReactNode {
  const { item } = props;
  const decision = item.decision!;
  const { client } = useSession();
  const toast = useToast();
  const [text, setText] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [pick, setPick] = useState<{ no: number; text: string } | null>(null);
  const [note, setNote] = useState('');
  const [needsResume, setNeedsResume] = useState(false);

  const send = async (payload: { selectedOption?: number; text?: string }): Promise<void> => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await client.post<AnswerResult>(
        `/decisions/${encodeURIComponent(decision.id)}/answer`,
        payload,
        { idempotency: true },
      );
      toast.success(res.accepted ? ko.inbox.sent : ko.inbox.alreadyAnswered);
      setPick(null);
      setText('');
      if (res.requiresResume) setNeedsResume(true);
      else props.onDone();
    } catch (e) {
      setError(e instanceof Error ? e.message : ko.states.networkError);
      setPick(null);
    } finally {
      setBusy(false);
    }
  };

  const pause = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      await client.post(`/decisions/${encodeURIComponent(decision.id)}/pause`, undefined, {
        idempotency: true,
      });
      toast.success(ko.inbox.paused);
      props.onDone();
    } catch (e) {
      setError(e instanceof Error ? e.message : ko.states.networkError);
    } finally {
      setBusy(false);
    }
  };

  const resume = async (): Promise<void> => {
    setBusy(true);
    try {
      await client.post(
        `/tickets/${encodeURIComponent(item.ticket.key)}/actions/resume`,
        {
          expected: {
            status: item.ticket.status,
            waitingFor: item.ticket.waitingFor,
            holdReason: item.ticket.holdReason,
          },
        },
        { idempotency: true },
      );
      toast.success(ko.inbox.resumed);
      props.onDone();
    } catch (e) {
      setError(e instanceof Error ? e.message : ko.states.networkError);
    } finally {
      setBusy(false);
    }
  };

  const trimmed = text.trim();
  const open = decision.state === 'open';

  return (
    <div className="inbox-form">
      <p className="inbox-summary">{decision.summary}</p>
      {decision.state === 'expired' ? <p role="alert">{ko.inbox.expired}</p> : null}
      <div className="decision-options" role="group" aria-label={ko.ticketDetail.question}>
        {decision.options.map((o) => (
          <button
            key={o.no}
            type="button"
            className="btn option-btn"
            disabled={!open || busy}
            onClick={() => {
              setNote('');
              setPick({ no: o.no, text: o.text });
            }}
          >
            {ko.inbox.optionLabel(o.no, o.text)}
            {o.recommended ? <span className="badge"> {ko.inbox.recommended}</span> : null}
          </button>
        ))}
      </div>
      <label className="field">
        <span>{ko.inbox.extra}</span>
        <textarea
          value={text}
          maxLength={ANSWER_TEXT_MAX}
          rows={3}
          disabled={!open}
          onChange={(e) => setText(e.target.value)}
        />
      </label>
      {error ? (
        <p className="field-error" role="alert">
          {error}
        </p>
      ) : null}
      <div className="form-actions">
        <button type="button" className="btn" disabled={!open || busy} onClick={() => void pause()}>
          {ko.inbox.pause}
        </button>
        <button
          type="button"
          className="btn btn-primary"
          disabled={!open || busy || trimmed.length === 0}
          onClick={() => void send({ text: trimmed })}
        >
          {busy ? ko.inbox.sending : ko.inbox.send}
        </button>
        {needsResume ? (
          <button type="button" className="btn" disabled={busy} onClick={() => void resume()}>
            {ko.inbox.resume}
          </button>
        ) : null}
      </div>
      {pick ? (
        <ConfirmDialog
          title={ko.inbox.confirmTitle(pick.no)}
          impact={ko.inbox.optionLabel(pick.no, pick.text)}
          confirmLabel={ko.inbox.confirmSend}
          busy={busy}
          onConfirm={() => {
            const extra = note.trim();
            void send({ selectedOption: pick.no, ...(extra ? { text: extra } : {}) });
          }}
          onClose={() => setPick(null)}
        >
          <label className="field">
            <span>{ko.inbox.confirmBody}</span>
            <textarea
              value={note}
              maxLength={ANSWER_NOTE_MAX}
              rows={3}
              onChange={(e) => setNote(e.target.value)}
            />
          </label>
        </ConfirmDialog>
      ) : null}
    </div>
  );
}

function ItemCard(props: {
  item: InboxItem;
  now: number;
  expanded: boolean;
  onToggle: () => void;
  onDone: () => void;
}): ReactNode {
  const { item, now } = props;
  const t = item.ticket;
  const kind = kindOf(item);
  const key = encodeURIComponent(t.key);
  const label = kind === 'apply' ? ko.inbox.apply : (ko.inbox.kind[kind] ?? kind);
  const target =
    kind === 'approval' && item.approval
      ? { to: `/t/${key}/approvals/${encodeURIComponent(item.approval.id)}`, text: ko.inbox.review }
      : kind === 'apply'
        ? { to: `/t/${key}/apply`, text: ko.inbox.review }
        : { to: `/t/${key}`, text: ko.inbox.openTicket };
  const answerable = kind === 'answer' && item.decision !== null;

  return (
    <li className={`inbox-item${props.expanded ? ' is-open' : ''}`}>
      <div className="inbox-head">
        <button
          type="button"
          className="inbox-toggle"
          aria-expanded={props.expanded}
          onClick={props.onToggle}
        >
          <PriorityIcon priority={t.priority} />
          <strong>{t.key}</strong>
          <span className="badge">{label}</span>
          {kind === 'apply' && t.grade ? <GradeBadge grade={t.grade} /> : null}
          <span className="inbox-title">{t.title}</span>
          <span className="muted">
            {item.projectName} · {ko.inbox.waited(waitedText(t.waitingSinceAt ?? t.updatedAt, now))}
          </span>
        </button>
        {!answerable ? (
          <Link className="btn" to={target.to}>
            {target.text}
          </Link>
        ) : null}
      </div>
      {props.expanded ? (
        <div className="inbox-body">
          {answerable ? (
            <AnswerForm item={item} onDone={props.onDone} />
          ) : (
            <p className="inbox-summary">{item.requestSummary}</p>
          )}
        </div>
      ) : null}
    </li>
  );
}

export function InboxPage(): ReactNode {
  const { client } = useSession();
  const qc = useQueryClient();
  const now = useNow();
  const [selected, setSelected] = useState<string | null>(null);
  const q = useQuery({
    queryKey: [...qk.inbox, 'list'],
    queryFn: () => client.get<{ items: InboxItem[]; count: number }>('/inbox'),
  });
  const items = q.data?.items ?? [];

  // 목록에서 사라진 항목의 선택은 풀고, 처음 열면 첫 항목을 펼친다(PC의 오른쪽 상세에 해당).
  useEffect(() => {
    if (items.length === 0) return;
    if (selected === null || !items.some((i) => i.ticket.id === selected)) {
      setSelected(items[0]!.ticket.id);
    }
  }, [items, selected]);

  const refresh = (): void => {
    void qc.invalidateQueries({ queryKey: qk.inbox });
    void qc.invalidateQueries({ queryKey: ['dashboard'] });
  };

  return (
    <section className="page inbox">
      <div className="page-head">
        <h1>{ko.inbox.title}</h1>
        {q.data ? <span className="muted">{ko.inbox.count(q.data.count)}</span> : null}
      </div>
      {q.isLoading ? (
        <Skeleton lines={4} onRetry={() => void q.refetch()} />
      ) : q.isError && items.length === 0 ? (
        <ErrorState error={q.error} onRetry={() => void q.refetch()} />
      ) : items.length === 0 ? (
        <EmptyState message={ko.inbox.empty} />
      ) : (
        <>
          {q.isError ? <ErrorState error={q.error} stale onRetry={() => void q.refetch()} /> : null}
          <ul className="inbox-list plain">
            {items.map((item) => (
              <ItemCard
                key={item.ticket.id}
                item={item}
                now={now}
                expanded={selected === item.ticket.id}
                onToggle={() => setSelected(selected === item.ticket.id ? null : item.ticket.id)}
                onDone={refresh}
              />
            ))}
          </ul>
        </>
      )}
    </section>
  );
}
