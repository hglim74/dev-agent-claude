import { useEffect, useRef, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { Navigate, useNavigate, useSearchParams } from 'react-router';
import { isApiError } from '../api/errors';
import type { LoginChallenge, TotpEnrollment, TotpVerifyResult } from '../api/types';
import { SetupRequired } from '../components/states';
import { ko } from '../messages/ko';
import { Qr } from './Qr';
import { safeNext } from './safe-next';
import { useSession } from './session';

// 13 5.1절 S-01: 암호 → (최초) TOTP 등록 → 코드 확인 → (최초) 복구 코드 → 앱.
// 실패 문구는 원인과 관계없이 "로그인할 수 없습니다"다(계정 존재 여부를 알리지 않는다).

type Step =
  | { kind: 'password' }
  | { kind: 'enroll'; token: string; enrollment: TotpEnrollment }
  | { kind: 'code'; token: string }
  | { kind: 'recovery'; codes: string[]; result: TotpVerifyResult };

export function LoginPage(): ReactNode {
  const { state, client, adopt } = useSession();
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const next = safeNext(params.get('next'));
  const [step, setStep] = useState<Step>({ kind: 'password' });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [setupRequired, setSetupRequired] = useState(false);
  const errorRef = useRef<HTMLParagraphElement>(null);

  useEffect(() => {
    if (error) errorRef.current?.focus();
  }, [error]);

  // 복구 코드를 확인하기 전에는 세션이 만들어졌어도 앱으로 보내지 않는다.
  if (state.status === 'authenticated' && step.kind !== 'recovery') {
    return <Navigate to={next} replace />;
  }
  if (state.status === 'anonymous' && state.setupRequired) {
    return (
      <LoginFrame title={ko.auth.setupRequired}>
        <SetupRequired />
      </LoginFrame>
    );
  }
  if (setupRequired) {
    return (
      <LoginFrame title={ko.auth.setupRequired}>
        <SetupRequired />
      </LoginFrame>
    );
  }

  const fail = (e: unknown): void => {
    if (isApiError(e) && e.code === 'setup_required') {
      setSetupRequired(true);
    } else if (isApiError(e) && e.code === 'login_blocked') setError(ko.auth.blocked);
    else if (isApiError(e) && e.code === 'challenge_expired') {
      setStep({ kind: 'password' });
      setError(ko.auth.expired);
    } else setError(ko.auth.failed);
  };

  const run = async (fn: () => Promise<void>): Promise<void> => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (e) {
      fail(e);
    } finally {
      setBusy(false);
    }
  };

  const onLogin = (username: string, password: string): Promise<void> =>
    run(async () => {
      const c = await client.post<LoginChallenge>('/auth/login', { username, password });
      if (c.next === 'totp_enroll') {
        const enrollment = await client.post<TotpEnrollment>('/auth/totp/enroll', {
          challengeToken: c.challengeToken,
        });
        setStep({ kind: 'enroll', token: c.challengeToken, enrollment });
      } else setStep({ kind: 'code', token: c.challengeToken });
    });

  const onVerify = (token: string, value: string, recovery: boolean): Promise<void> =>
    run(async () => {
      const r = await client.post<TotpVerifyResult>(
        '/auth/totp/verify',
        recovery
          ? { challengeToken: token, recoveryCode: value }
          : { challengeToken: token, code: value },
      );
      if (r.recoveryCodes && r.recoveryCodes.length > 0) {
        client.setCsrfToken(r.csrfToken);
        setStep({ kind: 'recovery', codes: r.recoveryCodes, result: r });
        return;
      }
      finish(r);
    });

  const finish = (r: TotpVerifyResult): void => {
    adopt({ user: r.user, csrfToken: r.csrfToken, reauthUntil: null });
    void navigate(next, { replace: true });
  };

  return (
    <LoginFrame title={titleOf(step)}>
      {error ? (
        <p ref={errorRef} id="login-error" role="alert" tabIndex={-1} className="field-error">
          {error}
        </p>
      ) : null}
      {step.kind === 'password' ? (
        <PasswordForm busy={busy} onSubmit={onLogin} errored={error !== null} />
      ) : null}
      {step.kind === 'enroll' ? (
        <EnrollForm
          enrollment={step.enrollment}
          busy={busy}
          onSubmit={(code) => onVerify(step.token, code, false)}
        />
      ) : null}
      {step.kind === 'code' ? (
        <CodeForm busy={busy} onSubmit={(v, rec) => onVerify(step.token, v, rec)} />
      ) : null}
      {step.kind === 'recovery' ? (
        <RecoveryCodes codes={step.codes} onContinue={() => finish(step.result)} />
      ) : null}
      {step.kind !== 'password' && step.kind !== 'recovery' ? (
        <button
          type="button"
          className="btn btn-link"
          onClick={() => {
            setStep({ kind: 'password' });
            setError(null);
          }}
        >
          {ko.auth.back}
        </button>
      ) : null}
    </LoginFrame>
  );
}

function titleOf(step: Step): string {
  switch (step.kind) {
    case 'password':
      return ko.auth.loginTitle;
    case 'enroll':
      return ko.auth.enrollTitle;
    case 'code':
      return ko.auth.totpTitle;
    case 'recovery':
      return ko.auth.recoveryTitle;
  }
}

function LoginFrame(props: { title: string; children: ReactNode }): ReactNode {
  return (
    <main id="main" className="login-wrap">
      <div className="login-card">
        <p className="brand">◆ {ko.appName}</p>
        <h1>{props.title}</h1>
        {props.children}
      </div>
    </main>
  );
}

function PasswordForm(props: {
  busy: boolean;
  errored: boolean;
  onSubmit: (u: string, p: string) => Promise<void>;
}): ReactNode {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const submit = (e: FormEvent): void => {
    e.preventDefault();
    void props.onSubmit(username, password);
  };
  const describedBy = props.errored ? 'login-error' : undefined;
  return (
    <form onSubmit={submit} noValidate>
      <div className="field">
        <label htmlFor="login-username">{ko.auth.username}</label>
        <input
          id="login-username"
          name="username"
          autoComplete="username"
          autoCapitalize="none"
          spellCheck={false}
          value={username}
          onChange={(e) => setUsername(e.target.value)}
          aria-describedby={describedBy}
        />
      </div>
      <div className="field">
        <label htmlFor="login-password">{ko.auth.password}</label>
        <input
          id="login-password"
          name="password"
          type="password"
          autoComplete="current-password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          aria-describedby={describedBy}
        />
      </div>
      <button type="submit" className="btn btn-primary btn-block" disabled={props.busy}>
        {props.busy ? ko.auth.submitting : ko.auth.submit}
      </button>
    </form>
  );
}

function CodeForm(props: {
  busy: boolean;
  onSubmit: (value: string, recovery: boolean) => Promise<void>;
}): ReactNode {
  const [value, setValue] = useState('');
  const [recovery, setRecovery] = useState(false);
  const submit = (e: FormEvent): void => {
    e.preventDefault();
    void props.onSubmit(value.trim(), recovery);
  };
  const label = recovery ? ko.auth.recoveryCode : ko.auth.totpCode;
  return (
    <form onSubmit={submit} noValidate>
      {recovery ? null : <p className="muted">{ko.auth.totpHint}</p>}
      <div className="field">
        <label htmlFor="login-code">{label}</label>
        <input
          id="login-code"
          name="code"
          inputMode={recovery ? 'text' : 'numeric'}
          autoComplete="one-time-code"
          autoCapitalize="none"
          spellCheck={false}
          value={value}
          onChange={(e) => setValue(e.target.value)}
        />
      </div>
      <button type="submit" className="btn btn-primary btn-block" disabled={props.busy}>
        {ko.auth.totpSubmit}
      </button>
      <button
        type="button"
        className="btn btn-link"
        onClick={() => {
          setRecovery((r) => !r);
          setValue('');
        }}
      >
        {recovery ? ko.auth.useCode : ko.auth.useRecovery}
      </button>
    </form>
  );
}

function EnrollForm(props: {
  enrollment: TotpEnrollment;
  busy: boolean;
  onSubmit: (code: string) => Promise<void>;
}): ReactNode {
  const [code, setCode] = useState('');
  const submit = (e: FormEvent): void => {
    e.preventDefault();
    void props.onSubmit(code.trim());
  };
  // 모바일에서만 의미가 있지만 데스크톱에서도 무해하다(`otpauth:` 앱이 없으면 아무 일도 없다).
  const uri = props.enrollment.otpauthUri;
  const openable = uri.startsWith('otpauth://');
  return (
    <form onSubmit={submit} noValidate>
      <p className="muted">{ko.auth.enrollIntro}</p>
      {openable ? (
        <a className="btn btn-block open-in-app" href={uri}>
          {ko.auth.openInApp}
        </a>
      ) : null}
      <Qr value={uri} label={ko.auth.qrAlt} />
      <p>
        {ko.auth.secretLabel}: <code className="secret">{props.enrollment.secret}</code>
      </p>
      <div className="field">
        <label htmlFor="enroll-code">{ko.auth.totpCode}</label>
        <input
          id="enroll-code"
          name="code"
          inputMode="numeric"
          autoComplete="one-time-code"
          value={code}
          onChange={(e) => setCode(e.target.value)}
        />
      </div>
      <button type="submit" className="btn btn-primary btn-block" disabled={props.busy}>
        {ko.auth.totpSubmit}
      </button>
    </form>
  );
}

function RecoveryCodes(props: { codes: string[]; onContinue: () => void }): ReactNode {
  const [saved, setSaved] = useState(false);
  return (
    <div>
      <p>{ko.auth.recoveryIntro}</p>
      <ul className="recovery-codes">
        {props.codes.map((c) => (
          <li key={c}>
            <code>{c}</code>
          </li>
        ))}
      </ul>
      <label className="check">
        <input type="checkbox" checked={saved} onChange={(e) => setSaved(e.target.checked)} />
        {ko.auth.recoverySaved}
      </label>
      <button
        type="button"
        className="btn btn-primary btn-block"
        disabled={!saved}
        onClick={props.onContinue}
      >
        {ko.auth.recoveryContinue}
      </button>
    </div>
  );
}
