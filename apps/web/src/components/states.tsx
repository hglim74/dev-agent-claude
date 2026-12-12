import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { Link } from 'react-router';
import { isApiError } from '../api/errors';
import { ko } from '../messages/ko';

// 13 10절 빈·로딩·오류 상태.

export function EmptyState(props: {
  message?: string;
  action?: ReactNode;
  filtered?: boolean;
  onResetFilter?: () => void;
}): ReactNode {
  const message =
    props.message ?? (props.filtered ? ko.states.filteredEmpty : ko.states.emptyDefault);
  return (
    <div className="state state-empty">
      <p>{message}</p>
      {props.filtered && props.onResetFilter ? (
        <button type="button" className="btn" onClick={props.onResetFilter}>
          {ko.states.filterReset}
        </button>
      ) : null}
      {props.action}
    </div>
  );
}

/** 로딩: 300ms 안에 끝나면 아무것도 보이지 않고, 10초를 넘으면 "응답이 늦습니다 [다시 시도]". */
export function Skeleton(props: {
  lines?: number;
  onRetry?: () => void;
  showAfterMs?: number;
  slowAfterMs?: number;
}): ReactNode {
  const showAfter = props.showAfterMs ?? 300;
  const slowAfter = props.slowAfterMs ?? 10_000;
  const [visible, setVisible] = useState(false);
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    const a = setTimeout(() => setVisible(true), showAfter);
    const b = setTimeout(() => setSlow(true), slowAfter);
    return () => {
      clearTimeout(a);
      clearTimeout(b);
    };
  }, [showAfter, slowAfter]);
  if (!visible) return null;
  const lines = props.lines ?? 3;
  return (
    <div className="skeleton" role="status" aria-busy="true" aria-label={ko.common.loading}>
      {Array.from({ length: lines }, (_, i) => (
        <div key={i} className="skeleton-line" />
      ))}
      {slow ? (
        <p>
          {ko.common.slow}{' '}
          {props.onRetry ? (
            <button type="button" className="btn" onClick={props.onRetry}>
              {ko.common.retry}
            </button>
          ) : null}
        </p>
      ) : null}
    </div>
  );
}

export function ErrorState(props: {
  error: unknown;
  onRetry?: () => void;
  stale?: boolean;
}): ReactNode {
  const [copied, setCopied] = useState(false);
  const err = isApiError(props.error) ? props.error : null;

  if (err?.status === 404) {
    return (
      <div className="state state-error" role="alert">
        <p>{ko.states.notFoundItem}</p>
        <Link className="btn" to="/">
          {ko.common.dashboard}
        </Link>
      </div>
    );
  }
  if (err?.code === 'setup_required') return <SetupRequired />;

  let message = err ? err.message : ko.states.networkError;
  if (err?.status === 429 && err.retryAfter !== null)
    message = ko.states.rateLimited(err.retryAfter);
  const requestId = err?.requestId ?? null;
  const copy = (): void => {
    if (!requestId) return;
    void navigator.clipboard?.writeText(requestId).then(() => setCopied(true));
  };
  return (
    <div className="state state-error" role="alert">
      {props.stale ? <p className="muted">{ko.common.updateFailed}</p> : null}
      <p>{message}</p>
      {requestId ? (
        <p className="muted">
          {ko.common.requestId}: <code>{requestId}</code>{' '}
          <button type="button" className="btn btn-small" onClick={copy}>
            {copied ? ko.common.copied : ko.common.copy}
          </button>
        </p>
      ) : null}
      {props.onRetry ? (
        <button type="button" className="btn" onClick={props.onRetry}>
          {ko.common.retry}
        </button>
      ) : null}
    </div>
  );
}

export function SetupRequired(): ReactNode {
  return (
    <div className="state state-error" role="alert">
      <p>{ko.states.setupRequired}</p>
      <pre className="code-block">{ko.states.setupCommand}</pre>
    </div>
  );
}

export function NotFoundPage(): ReactNode {
  return (
    <div className="state state-error">
      <h1>{ko.states.notFoundPage}</h1>
      <Link className="btn" to="/">
        {ko.common.dashboard}
      </Link>
    </div>
  );
}

export function PlaceholderPage(props: { title: string }): ReactNode {
  return (
    <section>
      <h1>{props.title}</h1>
      <EmptyState message={`${ko.states.placeholderTitle} ${ko.states.placeholderBody}`} />
    </section>
  );
}
