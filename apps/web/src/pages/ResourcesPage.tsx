import { useState } from 'react';
import type { ReactNode } from 'react';
import { Link } from 'react-router';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { isApiError } from '../api/errors';
import { qk } from '../api/query-keys';
import type { ResourceSnapshot, Ticket } from '../api/types';
import { useSession } from '../auth/session';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { ConflictNotice } from '../components/ConflictNotice';
import { ErrorState, Skeleton } from '../components/states';
import { useToast } from '../components/Toast';
import { formatClock } from '../lib/time';
import { ko } from '../messages/ko';
import { CancelFlow } from './CancelFlow';
import { queueReasonText } from './DashboardPage';
import { SystemTabs } from './SystemTabs';
import { useNow } from './common';

// 13 5.18절 자원·병렬 실행 현황(S-25). 보이는 동안 5초마다 조회한다(숨겨지면 TanStack Query가 멈춘다).

const l = ko.resources;
export const RESOURCE_POLL_MS = 5000;

export type Level = 'ok' | 'assign' | 'pause';

/** 값이 작을수록 나쁜 지표(메모리·디스크): 정지 기준 이하 → pause, 배정 기준 미만 → assign. */
export function levelLow(v: number | null, assign: number, pause: number): Level {
  if (v === null) return 'ok';
  if (v <= pause) return 'pause';
  if (v < assign) return 'assign';
  return 'ok';
}

/** 값이 클수록 나쁜 지표(부하): 정지 기준 이상 → pause, 배정 기준 초과 → assign. */
export function levelHigh(v: number | null, assign: number, pause: number): Level {
  if (v === null) return 'ok';
  if (v >= pause) return 'pause';
  if (v > assign) return 'assign';
  return 'ok';
}

const num = (v: number | null, digits = 1): string => (v === null ? '—' : v.toFixed(digits));

function LevelText(props: { level: Level }): ReactNode {
  if (props.level === 'pause') return <strong className="level-pause">{l.pauseWarn}</strong>;
  if (props.level === 'assign') return <strong className="level-assign">{l.assignWarn}</strong>;
  return null;
}

function Tile(props: {
  title: string;
  value: string;
  extra?: string;
  level: Level;
  thresholds: string;
}): ReactNode {
  return (
    <div className="card resource-tile">
      <h3>{props.title}</h3>
      <p className="resource-value">
        {props.value} {props.extra ? <span className="muted">({props.extra})</span> : null}
      </p>
      <LevelText level={props.level} />
      <p className="muted">{props.thresholds}</p>
    </div>
  );
}

type Pending = { kind: 'hold' | 'cancel'; ticket: Ticket };

function PausedRow(props: {
  item: ResourceSnapshot['paused'][number];
  now: number;
  onAction: (kind: 'hold' | 'cancel', key: string) => void;
}): ReactNode {
  const { item, now } = props;
  const p = item.pause;
  const cause = p.cause ? (l.pauseCause[p.cause] ?? p.cause) : '—';
  return (
    <li className="resource-row">
      <Link to={`/t/${encodeURIComponent(item.ticketKey)}`}>
        <strong>{item.ticketKey}</strong>
      </Link>{' '}
      ⏸ {cause}
      {p.detail ? (
        <span className="muted">
          {' '}
          {num(p.detail.value)} · {l.threshold(num(p.detail.threshold))}
        </span>
      ) : null}
      <span className="muted">
        {p.pausedAt ? ` · ${formatClock(p.pausedAt, now)}` : ''} · {l.count(p.pauseCount)}
      </span>{' '}
      <span className="btn-row">
        <button
          type="button"
          className="btn btn-small"
          onClick={() => props.onAction('hold', item.ticketKey)}
        >
          {l.holdBtn}
        </button>
        <button
          type="button"
          className="btn btn-small"
          onClick={() => props.onAction('cancel', item.ticketKey)}
        >
          {l.cancelBtn}
        </button>
      </span>
    </li>
  );
}

export function ResourcesPage(): ReactNode {
  const { client } = useSession();
  const qc = useQueryClient();
  const toast = useToast();
  const now = useNow();
  const [pending, setPending] = useState<Pending | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const q = useQuery({
    queryKey: ['system', 'resources'],
    queryFn: () => client.get<ResourceSnapshot>('/system/resources'),
    refetchInterval: RESOURCE_POLL_MS,
    refetchIntervalInBackground: false,
  });

  // "일시정지"·"취소"는 먼저 티켓을 읽어 `expected` 값을 얻고 확인 창을 거친다.
  const begin = async (kind: 'hold' | 'cancel', key: string): Promise<void> => {
    setError(null);
    try {
      const t = await client.get<Ticket>(`/tickets/${encodeURIComponent(key)}`);
      setPending({ kind, ticket: t });
    } catch (e) {
      setError(e);
    }
  };

  const hold = async (t: Ticket): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      await client.post(
        `/tickets/${encodeURIComponent(t.key)}/actions/pause`,
        { expected: { status: t.status, waitingFor: t.waitingFor, holdReason: t.holdReason } },
        { idempotency: true },
      );
      toast.success(l.held);
      setPending(null);
      void qc.invalidateQueries({ queryKey: ['system'] });
      void qc.invalidateQueries({ queryKey: qk.tickets });
    } catch (e) {
      setError(e);
      setPending(null);
    } finally {
      setBusy(false);
    }
  };

  let body: ReactNode;
  if (q.isLoading) body = <Skeleton lines={4} onRetry={() => void q.refetch()} />;
  else if (q.isError || !q.data)
    body = <ErrorState error={q.error} onRetry={() => void q.refetch()} />;
  else {
    const s = q.data;
    const mem = levelLow(s.memory.availableGiB, s.memory.assign, s.memory.pause);
    const load = levelHigh(s.load.value, s.load.assign, s.load.pause);
    const disk = levelLow(s.disk.freeGb, s.disk.assign, s.disk.pause);
    body = (
      <>
        <p className="muted">
          {s.sampledAt ? l.sampledAt(formatClock(s.sampledAt, now)) : l.noSample}
        </p>
        <div className="resource-tiles">
          <Tile
            title={l.memory}
            value={s.memory.availableGiB === null ? '—' : `${num(s.memory.availableGiB)}GiB`}
            extra={
              s.memory.effectiveGiB === null ? undefined : l.effective(num(s.memory.effectiveGiB))
            }
            level={mem}
            thresholds={l.thresholds(
              num(s.memory.assign),
              num(s.memory.pause),
              num(s.memory.resume),
            )}
          />
          <Tile
            title={l.load}
            value={num(s.load.value, 2)}
            extra={l.cpu(s.load.cpuCount)}
            level={load}
            thresholds={l.thresholds(
              num(s.load.assign, 2),
              num(s.load.pause, 2),
              num(s.load.resume, 2),
            )}
          />
          <Tile
            title={l.disk}
            value={s.disk.freeGb === null ? '—' : `${num(s.disk.freeGb)}GB`}
            level={disk}
            thresholds={l.thresholds(
              num(s.disk.assign, 0),
              num(s.disk.pause, 0),
              num(s.disk.resume, 0),
            )}
          />
        </div>
        <section aria-labelledby="slots-title">
          <h2 id="slots-title">{l.slots}</h2>
          <p>
            AI {s.slots.ai.running}/{s.slots.ai.max} · 빌드 {s.slots.build.running}/
            {s.slots.build.max}
          </p>
        </section>
        <section aria-labelledby="paused-title">
          <h2 id="paused-title">{l.pausedTitle(s.paused.length)}</h2>
          {s.paused.length === 0 ? (
            <p className="muted">{l.noPaused}</p>
          ) : (
            <ul className="plain">
              {s.paused.map((p) => (
                <PausedRow
                  key={p.jobId}
                  item={p}
                  now={now}
                  onAction={(k, key) => void begin(k, key)}
                />
              ))}
            </ul>
          )}
        </section>
        <section aria-labelledby="queue-title">
          <h2 id="queue-title">{l.queueReasons}</h2>
          <p>{queueReasonText(s.queuedByReason) || l.noQueue}</p>
        </section>
        <p>
          <Link className="btn btn-small" to="/settings?tab=resources">
            {l.editSettings}
          </Link>
        </p>
      </>
    );
  }

  return (
    <section className="page resources">
      <div className="page-head">
        <h1>{l.title}</h1>
      </div>
      <SystemTabs />
      {isApiError(error) && error.isConflict ? (
        <ConflictNotice error={error} onRecheck={() => void q.refetch()} />
      ) : error ? (
        <p className="field-error" role="alert">
          {error instanceof Error ? error.message : ko.states.networkError}
        </p>
      ) : null}
      {body}
      {pending?.kind === 'hold' ? (
        <ConfirmDialog
          title={l.holdTitle}
          impact={l.holdBody(pending.ticket.key)}
          confirmLabel={l.holdBtn}
          busy={busy}
          onConfirm={() => void hold(pending.ticket)}
          onClose={() => setPending(null)}
        />
      ) : null}
      {pending?.kind === 'cancel' ? (
        <CancelFlow
          ticket={pending.ticket}
          onClose={() => setPending(null)}
          onDone={() => void qc.invalidateQueries({ queryKey: ['system'] })}
        />
      ) : null}
    </section>
  );
}
