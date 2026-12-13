import { useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { isApiError } from '../api/errors';
import type { AuthSession } from '../api/types';
import { Qr } from '../auth/Qr';
import { useSession } from '../auth/session';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { ReauthDialog } from '../components/ReauthDialog';
import { ErrorState, Skeleton } from '../components/states';
import { useToast } from '../components/Toast';
import { ko } from '../messages/ko';
import { PushCard } from './PushCard';
import { TimeText, useNow } from './common';

// 13 5.17절 계정·보안(S-23): 세션 목록·폐기, 암호·TOTP·복구 코드(재인증), 푸시, 로그아웃.

const l = ko.account;

const isReauth = (e: unknown): boolean =>
  isApiError(e) && e.status === 403 && e.code === 'reauth_required';

/** User-Agent를 "Chrome · Linux"처럼 짧게 줄인다. */
export function shortAgent(ua: string | null): string {
  if (!ua) return '—';
  const br = /Edg\//.test(ua)
    ? 'Edge'
    : /Firefox\//.test(ua)
      ? 'Firefox'
      : /Chrome\//.test(ua)
        ? 'Chrome'
        : /Safari\//.test(ua)
          ? 'Safari'
          : '브라우저';
  const os = /Android/.test(ua)
    ? 'Android'
    : /iPhone|iPad|iPod/.test(ua)
      ? 'iOS'
      : /Windows/.test(ua)
        ? 'Windows'
        : /Mac OS X|Macintosh/.test(ua)
          ? 'macOS'
          : /Linux/.test(ua)
            ? 'Linux'
            : '';
  return os ? `${br} · ${os}` : br;
}

function Sessions(): ReactNode {
  const { client, expire } = useSession();
  const qc = useQueryClient();
  const toast = useToast();
  const now = useNow();
  const [confirmAll, setConfirmAll] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const q = useQuery({
    queryKey: ['auth', 'sessions'],
    queryFn: () => client.get<{ items: AuthSession[] }>('/auth/sessions'),
  });
  const done = (): void => {
    toast.success(l.revoked);
    void qc.invalidateQueries({ queryKey: ['auth', 'sessions'] });
  };
  const fail = (e: unknown): void =>
    setError(e instanceof Error ? e.message : ko.states.networkError);

  const revoke = async (s: AuthSession): Promise<void> => {
    setError(null);
    try {
      await client.delete(`/auth/sessions/${encodeURIComponent(s.id)}`);
      if (s.current) expire();
      else done();
    } catch (e) {
      fail(e);
    }
  };
  const revokeScope = async (scope: 'others' | 'all'): Promise<void> => {
    setError(null);
    try {
      await client.delete('/auth/sessions', { query: { scope } });
      setConfirmAll(false);
      if (scope === 'all') expire();
      else done();
    } catch (e) {
      setConfirmAll(false);
      fail(e);
    }
  };

  return (
    <section className="card" aria-labelledby="sessions-title">
      <h2 id="sessions-title">{l.sessions}</h2>
      {q.isLoading ? <Skeleton lines={2} onRetry={() => void q.refetch()} /> : null}
      {q.isError ? <ErrorState error={q.error} onRetry={() => void q.refetch()} /> : null}
      {q.data && q.data.items.length === 0 ? <p className="muted">{l.sessionsEmpty}</p> : null}
      {q.data && q.data.items.length > 0 ? (
        <ul className="plain session-list">
          {q.data.items.map((s) => (
            <li key={s.id}>
              <strong>{shortAgent(s.userAgent)}</strong>
              {s.current ? <span className="badge badge-ok">{l.current}</span> : null}{' '}
              <span className="muted">
                {l.ip} {s.ip ?? '—'} · {l.lastSeen} <TimeText at={s.lastSeenAt} now={now} />
              </span>{' '}
              <button type="button" className="btn btn-small" onClick={() => void revoke(s)}>
                {l.revoke}
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      {error ? (
        <p className="field-error" role="alert">
          {error}
        </p>
      ) : null}
      <div className="btn-row">
        <button type="button" className="btn" onClick={() => void revokeScope('others')}>
          {l.revokeOthers}
        </button>
        <button type="button" className="btn btn-danger" onClick={() => setConfirmAll(true)}>
          {l.revokeAll}
        </button>
      </div>
      {confirmAll ? (
        <ConfirmDialog
          title={l.revokeAll}
          impact={l.revokeAllConfirm}
          confirmLabel={l.revokeAll}
          danger
          onConfirm={() => void revokeScope('all')}
          onClose={() => setConfirmAll(false)}
        />
      ) : null}
    </section>
  );
}

function RecoveryCodes(props: { codes: string[] }): ReactNode {
  return (
    <div className="notice" role="status">
      <strong>{l.recoveryShown}</strong>
      <ul className="plain recovery-codes">
        {props.codes.map((c) => (
          <li key={c}>
            <code>{c}</code>
          </li>
        ))}
      </ul>
    </div>
  );
}

function Credentials(): ReactNode {
  const { client } = useSession();
  const toast = useToast();
  const [reauth, setReauth] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [password, setPassword] = useState('');
  const [totp, setTotp] = useState<{ secret: string; otpauthUri: string } | null>(null);
  const [code, setCode] = useState('');
  const [codes, setCodes] = useState<string[] | null>(null);

  /** 재인증이 필요하면 창을 열고, 성공해도 요청을 자동으로 다시 보내지 않는다(4절 6항). */
  const guard = async (fn: () => Promise<void>): Promise<void> => {
    setError(null);
    try {
      await fn();
    } catch (e) {
      if (isReauth(e)) setReauth(true);
      else setError(e instanceof Error ? e.message : ko.states.networkError);
    }
  };

  const changePassword = (e: FormEvent): void => {
    e.preventDefault();
    void guard(async () => {
      await client.put('/auth/password', { newPassword: password });
      setPassword('');
      toast.success(l.passwordChanged);
    });
  };
  const startTotp = (): void =>
    void guard(async () => {
      setCodes(null);
      setTotp(await client.post<{ secret: string; otpauthUri: string }>('/auth/totp/reset'));
    });
  const confirmTotp = (e: FormEvent): void => {
    e.preventDefault();
    void guard(async () => {
      const r = await client.post<{ recoveryCodes: string[] }>('/auth/totp/confirm', { code });
      setTotp(null);
      setCode('');
      setCodes(r.recoveryCodes);
      toast.success(l.totpDone);
    });
  };
  const regenerate = (): void =>
    void guard(async () => {
      setCodes(
        (await client.post<{ recoveryCodes: string[] }>('/auth/recovery-codes')).recoveryCodes,
      );
    });

  if (reauth)
    return (
      <ReauthDialog
        client={client}
        onClose={() => setReauth(false)}
        onDone={() => setReauth(false)}
      />
    );

  return (
    <section className="card" aria-labelledby="cred-title">
      <h2 id="cred-title">{l.credentials}</h2>
      <p className="muted">{l.reauthNote}</p>
      <form onSubmit={changePassword} className="field">
        <label htmlFor="new-password">{l.newPassword}</label>
        <input
          id="new-password"
          type="password"
          autoComplete="new-password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />
        <button type="submit" className="btn" disabled={password === ''}>
          {l.changePassword}
        </button>
      </form>
      <div className="btn-row">
        <button type="button" className="btn" onClick={startTotp}>
          {l.resetTotp}
        </button>
        <button type="button" className="btn" onClick={regenerate}>
          {l.recoveryCodes}
        </button>
      </div>
      {totp ? (
        <form onSubmit={confirmTotp} className="field">
          <Qr value={totp.otpauthUri} label={l.resetTotp} />
          <p>
            {l.totpSecret}: <code>{totp.secret}</code>
          </p>
          <label htmlFor="totp-code">{l.totpCode}</label>
          <input
            id="totp-code"
            inputMode="numeric"
            autoComplete="one-time-code"
            value={code}
            onChange={(e) => setCode(e.target.value)}
          />
          <button type="submit" className="btn btn-primary" disabled={code === ''}>
            {l.totpConfirm}
          </button>
        </form>
      ) : null}
      {codes ? <RecoveryCodes codes={codes} /> : null}
      {error ? (
        <p className="field-error" role="alert">
          {error}
        </p>
      ) : null}
    </section>
  );
}

export function AccountPage(): ReactNode {
  const { logout, state } = useSession();
  const username = state.status === 'authenticated' ? state.session.user.username : '';
  const out = useMutation({ mutationFn: logout });
  return (
    <section className="page account">
      <div className="page-head">
        <h1>{l.title}</h1>
        <span className="muted">{username}</span>
      </div>
      <Sessions />
      <Credentials />
      <PushCard />
      <div className="btn-row">
        <button type="button" className="btn" disabled={out.isPending} onClick={() => out.mutate()}>
          {l.logout}
        </button>
      </div>
    </section>
  );
}
