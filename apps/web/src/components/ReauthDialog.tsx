import { useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { isApiError } from '../api/errors';
import type { ApiClient } from '../api/client';
import { ko } from '../messages/ko';
import { Dialog } from './Dialog';

// 13 4절 6항·5.1절: `403 reauth_required`면 암호+TOTP로 재인증한다.
// 성공해도 원래 요청을 자동 실행하지 않고 `onDone`으로 확인 창에 돌아가게 한다.
export function ReauthDialog(props: {
  client: ApiClient;
  onDone: (reauthUntil: number | null) => void;
  onClose: () => void;
}): ReactNode {
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const r = await props.client.post<{ reauthUntil: number | null }>('/auth/reauth', {
        password,
        code,
      });
      props.onDone(r?.reauthUntil ?? null);
    } catch (err) {
      setError(
        isApiError(err) && err.code === 'login_blocked' ? ko.auth.blocked : ko.auth.reauthFailed,
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      title={ko.auth.reauthTitle}
      onClose={props.onClose}
      initialFocus="input[name=password]"
      description={ko.auth.reauthIntro}
      footer={
        <button type="submit" form="reauth-form" className="btn btn-primary" disabled={busy}>
          {ko.auth.reauthSubmit}
        </button>
      }
    >
      <form id="reauth-form" onSubmit={(e) => void submit(e)} noValidate>
        <div className="field">
          <label htmlFor="reauth-password">{ko.auth.password}</label>
          <input
            id="reauth-password"
            name="password"
            type="password"
            autoComplete="current-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            aria-describedby={error ? 'reauth-error' : undefined}
          />
        </div>
        <div className="field">
          <label htmlFor="reauth-code">{ko.auth.totpCode}</label>
          <input
            id="reauth-code"
            name="code"
            inputMode="numeric"
            autoComplete="one-time-code"
            value={code}
            onChange={(e) => setCode(e.target.value)}
          />
        </div>
        {error ? (
          <p id="reauth-error" role="alert" className="field-error">
            {error}
          </p>
        ) : null}
      </form>
    </Dialog>
  );
}
