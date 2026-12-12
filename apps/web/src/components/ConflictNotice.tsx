import type { ReactNode } from 'react';
import type { ApiRequestError } from '../api/errors';
import { ko } from '../messages/ko';

// 13 4절 3항: 412·409는 자동 재전송하지 않고 최신 값을 보여 준 뒤 다시 확인받는다.
export function ConflictNotice(props: {
  error: ApiRequestError;
  onRecheck?: () => void;
}): ReactNode {
  const current = props.error.current;
  return (
    <div role="alert" className="notice notice-warn">
      <strong>{ko.conflict.title}</strong>
      <p>{ko.conflict.body}</p>
      {current ? (
        <details>
          <summary>{ko.conflict.current}</summary>
          <pre className="code-block">{JSON.stringify(current, null, 2)}</pre>
        </details>
      ) : null}
      {props.onRecheck ? (
        <button type="button" className="btn" onClick={props.onRecheck}>
          {ko.conflict.recheck}
        </button>
      ) : null}
    </div>
  );
}
