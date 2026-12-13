import { useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { API_PREFIX, newIdempotencyKey } from '../api/client';
import { isApiError } from '../api/errors';
import { qk } from '../api/query-keys';
import type {
  Approval,
  Release,
  ReleaseDefaults,
  ReleaseRollout,
  RolloutAction,
  Ticket,
  TicketSummary,
} from '../api/types';
import { useSession } from '../auth/session';
import { Dialog } from '../components/Dialog';
import { ReauthDialog } from '../components/ReauthDialog';
import { EmptyState, ErrorState, Skeleton } from '../components/states';
import { StatusBadge } from '../components/badges';
import { useToast } from '../components/Toast';
import { ko } from '../messages/ko';
import { TimelinePanel } from './Timeline';
import { useProjectScope } from './common';
import {
  NOTE_MAX,
  canCompleteManual,
  canPromote,
  higherTracks,
  needsReauth,
  nextPercents,
  openSteps,
  pctText,
  rolloutButtons,
  showRollout,
  stageIndex,
  toFraction,
  validateCreate,
  type CreateErrors,
} from './release-model';

// 13 5.15절 릴리즈(S-17 목록·생성, S-18 상세): 생성 폼, 진행, 수동 단계 가이드, 출시 관리(단계적 출시), 승격.

const l = ko.release;
const CONSOLE_URL = 'https://play.google.com/console';

function errorText(err: unknown): string {
  if (isApiError(err)) return l.errors[err.code] ?? err.message;
  return err instanceof Error ? err.message : ko.states.networkError;
}

// ───────── S-17: 목록 ─────────

interface ReleaseRow {
  ticket: TicketSummary;
  release: Release;
}

export function ReleaseListPage(): ReactNode {
  const scope = useProjectScope();
  const { client } = useSession();
  const slug = scope.slug ?? '';
  const list = useQuery({
    queryKey: ['release', 'list', slug],
    queryFn: () =>
      client.get<{ items: ReleaseRow[] }>(`/projects/${encodeURIComponent(slug)}/releases`),
    enabled: slug !== '',
  });
  const defaults = useQuery({
    queryKey: ['release', 'defaults', slug],
    queryFn: () =>
      client.get<ReleaseDefaults>(`/projects/${encodeURIComponent(slug)}/releases/defaults`),
    enabled: slug !== '',
    retry: false,
  });
  if (!slug) return <EmptyState message={l.chooseProject} />;
  if (list.isLoading) return <Skeleton lines={4} />;
  if (list.isError) return <ErrorState error={list.error} onRetry={() => void list.refetch()} />;
  const openKey = defaults.data?.openReleaseTicketKey ?? null;
  const items = list.data?.items ?? [];
  return (
    <section className="page release">
      <header className="page-head">
        <h1>{l.listTitle}</h1>
        {openKey ? (
          <Link className="btn" to={`/t/${encodeURIComponent(openKey)}/release`}>
            {l.openRelease(openKey)}
          </Link>
        ) : (
          <Link className="btn btn-primary" to={`/p/${encodeURIComponent(slug)}/releases/new`}>
            {l.createButton}
          </Link>
        )}
      </header>
      {items.length === 0 ? (
        <EmptyState message={l.empty} />
      ) : (
        <ul className="plain release-list">
          {items.map(({ ticket, release }) => (
            <li key={ticket.id}>
              <Link to={`/t/${encodeURIComponent(ticket.key)}/release`}>{ticket.key}</Link>{' '}
              {release.versionName}
              {release.versionCode !== null ? ` (${release.versionCode})` : ''}
              {release.track ? ` · ${release.track}` : ''} · <StatusBadge ticket={ticket} />
              {release.rolloutStatus
                ? ` · ${l.rolloutStatus[release.rolloutStatus] ?? release.rolloutStatus}${
                    release.userFraction !== null && release.rolloutStatus === 'inProgress'
                      ? ` ${pctText(release.userFraction)}`
                      : ''
                  }`
                : ''}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

// ───────── S-17: 생성 폼 ─────────

export function ReleaseCreatePage(): ReactNode {
  const scope = useProjectScope();
  const { client } = useSession();
  const navigate = useNavigate();
  const toast = useToast();
  const slug = scope.slug ?? '';
  const defaults = useQuery({
    queryKey: ['release', 'defaults', slug],
    queryFn: () =>
      client.get<ReleaseDefaults>(`/projects/${encodeURIComponent(slug)}/releases/defaults`),
    enabled: slug !== '',
    retry: false,
  });
  const [form, setForm] = useState<{
    versionName: string;
    versionCode: string;
    track: string;
    percent: string;
    notes: Record<string, string>;
    confirmed: boolean;
  } | null>(null);
  const [newLang, setNewLang] = useState('');
  const [errors, setErrors] = useState<CreateErrors>({});
  const [apiError, setApiError] = useState<string | null>(null);
  const [reauth, setReauth] = useState(false);
  const [busy, setBusy] = useState(false);

  if (!slug) return <EmptyState message={l.chooseProject} />;
  if (defaults.isLoading) return <Skeleton lines={5} />;
  if (defaults.isError || !defaults.data) {
    return <ErrorState error={defaults.error} onRetry={() => void defaults.refetch()} />;
  }
  const d = defaults.data;
  if (d.openReleaseTicketKey) {
    return (
      <section className="page release">
        <h1>{l.createTitle}</h1>
        <Link className="btn" to={`/t/${encodeURIComponent(d.openReleaseTicketKey)}/release`}>
          {l.openRelease(d.openReleaseTicketKey)}
        </Link>
      </section>
    );
  }
  const f = form ?? {
    versionName: d.versionName ?? '',
    versionCode: d.versionCode !== null ? String(d.versionCode) : '',
    track: d.track ?? 'internal',
    percent: '100',
    notes: { 'ko-KR': '' },
    confirmed: false,
  };
  const set = (p: Partial<typeof f>): void => setForm({ ...f, ...p });
  const play = d.deployTarget === 'google_play';
  const changed = d.buildFiles.changed.length > 0;

  const submit = async (e?: FormEvent): Promise<void> => {
    e?.preventDefault();
    if (busy) return;
    const errs = validateCreate(
      {
        versionName: f.versionName,
        versionCode: f.versionCode,
        track: f.track,
        percent: f.percent,
        notes: f.notes,
        needVersionCode: d.versionCode !== null,
        target: d.deployTarget,
        buildChanged: play && changed,
        buildConfirmed: f.confirmed,
      },
      { ...l, buildConfirm: l.buildNeedConfirm },
    );
    setErrors(errs);
    if (Object.keys(errs).length > 0) return;
    setBusy(true);
    setApiError(null);
    try {
      const res = await client.post<{ ticket: { key: string } }>(
        `/projects/${encodeURIComponent(slug)}/releases`,
        {
          versionName: f.versionName.trim(),
          ...(d.versionCode !== null ? { versionCode: Number(f.versionCode) } : {}),
          ...(play
            ? {
                track: f.track,
                ...(f.track === 'production'
                  ? { userFraction: toFraction(Number(f.percent)) }
                  : {}),
                releaseNotes: f.notes,
              }
            : {}),
          buildFilesDigest: d.buildFiles.digest,
        },
        { idempotency: newIdempotencyKey() },
      );
      toast.success(l.created);
      navigate(`/t/${encodeURIComponent(res.ticket.key)}/release`);
    } catch (x) {
      if (isApiError(x) && x.code === 'reauth_required') setReauth(true);
      else setApiError(errorText(x));
    } finally {
      setBusy(false);
    }
  };

  if (reauth) {
    return (
      <ReauthDialog
        client={client}
        onClose={() => setReauth(false)}
        onDone={() => setReauth(false)}
      />
    );
  }
  return (
    <section className="page release">
      <h1>{l.createTitle}</h1>
      <p className="muted">
        {d.currentVersion
          ? l.currentVersion(d.currentVersion.versionName, d.currentVersion.versionCode)
          : ''}{' '}
        {!d.remoteVersionChecked && play ? l.remoteUnchecked : ''}
      </p>
      <form onSubmit={(e) => void submit(e)} noValidate>
        <div className="field">
          <label htmlFor="rel-name">{l.versionName}*</label>
          <input
            id="rel-name"
            type="text"
            value={f.versionName}
            onChange={(e) => set({ versionName: e.target.value })}
          />
          {errors.versionName ? <p className="field-error">{errors.versionName}</p> : null}
        </div>
        {d.versionCode !== null ? (
          <div className="field">
            <label htmlFor="rel-code">{l.versionCode}*</label>
            <input
              id="rel-code"
              type="text"
              inputMode="numeric"
              value={f.versionCode}
              onChange={(e) => set({ versionCode: e.target.value })}
            />
            {errors.versionCode ? <p className="field-error">{errors.versionCode}</p> : null}
          </div>
        ) : null}
        {play ? (
          <>
            <div className="field">
              <label htmlFor="rel-track">{l.track}</label>
              <select
                id="rel-track"
                value={f.track}
                onChange={(e) => set({ track: e.target.value })}
              >
                {['internal', 'alpha', 'beta', 'production'].map((t) => (
                  <option key={t} value={t}>
                    {t}
                  </option>
                ))}
              </select>
            </div>
            {f.track === 'production' ? (
              <div className="field">
                <label htmlFor="rel-pct">{l.percent}</label>
                <input
                  id="rel-pct"
                  type="text"
                  inputMode="numeric"
                  value={f.percent}
                  onChange={(e) => set({ percent: e.target.value })}
                />
                {errors.percent ? <p className="field-error">{errors.percent}</p> : null}
              </div>
            ) : null}
            {Object.entries(f.notes).map(([lang, text]) => (
              <div className="field" key={lang}>
                <label htmlFor={`rel-note-${lang}`}>
                  {l.notes(lang)}
                  {lang === 'ko-KR' ? '*' : ''}
                </label>
                <textarea
                  id={`rel-note-${lang}`}
                  rows={3}
                  value={text}
                  maxLength={NOTE_MAX}
                  onChange={(e) => set({ notes: { ...f.notes, [lang]: e.target.value } })}
                />
                <span className="muted">{l.noteCount(text.length)}</span>
              </div>
            ))}
            {errors.notes ? <p className="field-error">{errors.notes}</p> : null}
            <div className="field">
              <input
                type="text"
                aria-label={l.langPlaceholder}
                placeholder={l.langPlaceholder}
                value={newLang}
                onChange={(e) => setNewLang(e.target.value)}
              />{' '}
              <button
                type="button"
                className="btn btn-small"
                disabled={!newLang.trim() || newLang.trim() in f.notes}
                onClick={() => {
                  set({ notes: { ...f.notes, [newLang.trim()]: '' } });
                  setNewLang('');
                }}
              >
                {l.addLang}
              </button>
            </div>
            {changed ? (
              <div className="notice notice-warn">
                <p>{l.buildChanged}</p>
                <ul className="plain">
                  {d.buildFiles.changed.map((p) => (
                    <li key={p}>
                      <code>{p}</code>
                    </li>
                  ))}
                </ul>
                <label className="check">
                  <input
                    type="checkbox"
                    checked={f.confirmed}
                    onChange={(e) => set({ confirmed: e.target.checked })}
                  />
                  {l.buildConfirm}
                </label>
                {errors.build ? <p className="field-error">{errors.build}</p> : null}
              </div>
            ) : null}
          </>
        ) : (
          <p className="muted">{l.targetNone}</p>
        )}
        <p className="muted">{l.guideNew}</p>
        {apiError ? (
          <p role="alert" className="field-error">
            {apiError}
          </p>
        ) : null}
        <button type="submit" className="btn btn-primary" disabled={busy}>
          {l.start}
        </button>
      </form>
    </section>
  );
}

// ───────── S-18: 상세 ─────────

export function ReleaseDetailPage(): ReactNode {
  const { t: key = '' } = useParams();
  const { client } = useSession();
  const view = useQuery({
    queryKey: ['release', 'detail', key],
    queryFn: () => client.get<Release>(`/tickets/${encodeURIComponent(key)}/release`),
    retry: false,
  });
  const ticket = useQuery({
    queryKey: qk.ticket(key),
    queryFn: () => client.get<Ticket>(`/tickets/${encodeURIComponent(key)}`),
  });
  const approvals = useQuery({
    queryKey: qk.ticketExtra(key, 'approvals'),
    queryFn: () =>
      client.get<{ items: Approval[] }>(`/tickets/${encodeURIComponent(key)}/approvals`),
  });
  if (view.isLoading || ticket.isLoading) return <Skeleton lines={6} />;
  if (view.isError || !view.data || !ticket.data) {
    return <ErrorState error={view.error ?? ticket.error} onRetry={() => void view.refetch()} />;
  }
  const rel = view.data;
  const t = ticket.data;
  const pending = (approvals.data?.items ?? []).find(
    (a) => a.kind === 'release' && a.state === 'pending',
  );
  return (
    <section className="page release">
      <header className="page-head">
        <h1>
          {t.key} {l.detailTitle(rel.versionName ?? '')}
          {rel.versionCode !== null ? ` (${rel.versionCode})` : ''}
          {rel.track
            ? ` · ${rel.track}${rel.requestedUserFraction !== null ? ` ${pctText(rel.requestedUserFraction)}` : ''}`
            : ''}
        </h1>
        <Link className="btn btn-small" to={`/t/${encodeURIComponent(t.key)}`}>
          {ko.apply.openTicket}
        </Link>
      </header>
      <Stages status={t.status} attempt={rel.attemptNo} />
      <BuildArtifact rel={rel} ticketKey={t.key} />
      {pending && t.status === 'release_approval' ? (
        <Link
          className="btn btn-primary"
          to={`/t/${encodeURIComponent(t.key)}/approvals/${pending.id}`}
        >
          {l.review}
        </Link>
      ) : null}
      {t.status === 'manual_step' ? <ManualSteps rel={rel} ticketKey={t.key} /> : null}
      {showRollout(t.status, rel) || canPromote(t.status, rel) ? (
        <Manage
          rel={rel}
          ticketKey={t.key}
          status={t.status}
          pendingApprovalId={pending?.id ?? null}
        />
      ) : null}
      <TimelinePanel ticket={t} />
    </section>
  );
}

function Stages(props: { status: string; attempt: number }): ReactNode {
  const at = stageIndex(props.status);
  return (
    <ol className="release-stages plain" aria-label={l.stagesLabel}>
      {l.stages.map((name, i) => (
        <li key={name} aria-current={i === at ? 'step' : undefined}>
          {i < at ? `${name} ✓` : i === at ? `[${name}]` : name}
          {i < l.stages.length - 1 ? ' → ' : ''}
        </li>
      ))}
      <li className="muted">{l.attempt(props.attempt)}</li>
    </ol>
  );
}

function BuildArtifact(props: { rel: Release; ticketKey: string }): ReactNode {
  const a = props.rel.artifact;
  if (!a && !props.rel.tagName) return null;
  return (
    <div className="release-artifact">
      <h2>{l.artifact}</h2>
      {props.rel.tagName ? (
        <p>
          {l.tag}: <code>{props.rel.tagName}</code>{' '}
          {props.rel.tagCommitSha ? <code>{props.rel.tagCommitSha.slice(0, 7)}</code> : null}
        </p>
      ) : null}
      {a ? (
        <ul className="plain">
          <li>
            {a.fileName} ({Math.round(a.sizeBytes / 1024 / 1024)}MB)
            {a.expired ? (
              <span className="muted"> · {l.expired}</span>
            ) : (
              <>
                {' '}
                <a
                  className="btn btn-small"
                  href={`${API_PREFIX}/tickets/${encodeURIComponent(props.ticketKey)}/release/artifact`}
                >
                  {l.download}
                </a>
              </>
            )}
          </li>
          <li>
            {l.sha}: <code>{a.sha256}</code>
          </li>
          {a.certSha256 ? (
            <li>
              {l.cert}: <code>{a.certSha256}</code>
            </li>
          ) : null}
        </ul>
      ) : null}
    </div>
  );
}

// ───────── 수동 단계(10 10절) ─────────

function ManualSteps(props: { rel: Release; ticketKey: string }): ReactNode {
  const { client } = useSession();
  const qc = useQueryClient();
  const toast = useToast();
  const [checked, setChecked] = useState<Set<string>>(new Set());
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const open = openSteps(props.rel);
  const ok = canCompleteManual(props.rel, checked);
  const done = async (): Promise<void> => {
    if (busy || !ok) return;
    setBusy(true);
    setError(null);
    try {
      await client.post(
        `/tickets/${encodeURIComponent(props.ticketKey)}/release/manual-steps/complete`,
        { stepIds: open.map((s) => s.id), ...(note.trim() ? { note: note.trim() } : {}) },
        { idempotency: newIdempotencyKey() },
      );
      toast.success(l.manualSent);
      setChecked(new Set());
      setNote('');
      void qc.invalidateQueries({ queryKey: ['release'] });
      void qc.invalidateQueries({ queryKey: ['tickets'] });
    } catch (x) {
      setError(errorText(x));
      void qc.invalidateQueries({ queryKey: ['release'] });
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="release-manual notice notice-warn">
      <h2>{l.manualTitle}</h2>
      {open.map((s) => (
        <article key={s.id} className="release-guide">
          <pre className="guide-doc">{s.instructions}</pre>
          <p className="muted">
            {l.manualVerify}: {s.verifyHint}
          </p>
          <label className="check">
            <input
              type="checkbox"
              checked={checked.has(s.id)}
              onChange={(e) => {
                const next = new Set(checked);
                if (e.target.checked) next.add(s.id);
                else next.delete(s.id);
                setChecked(next);
              }}
            />
            {l.manualCheck(s.guideId)}
          </label>
        </article>
      ))}
      <p>
        <a href={CONSOLE_URL} target="_blank" rel="noopener noreferrer">
          {l.consoleLink}
        </a>
      </p>
      <div className="field">
        <label htmlFor="manual-note">{l.manualNote}</label>
        <textarea
          id="manual-note"
          rows={2}
          value={note}
          onChange={(e) => setNote(e.target.value)}
        />
      </div>
      {!ok ? <p className="muted">{l.manualOpenAll}</p> : null}
      {error ? (
        <p role="alert" className="field-error">
          {error}
        </p>
      ) : null}
      <button
        type="button"
        className="btn btn-primary"
        disabled={!ok || busy}
        onClick={() => void done()}
      >
        {l.manualDone}
      </button>
    </div>
  );
}

// ───────── 출시 관리·승격(10 8.5·8.6절) ─────────

function Manage(props: {
  rel: Release;
  ticketKey: string;
  status: string;
  pendingApprovalId: string | null;
}): ReactNode {
  const { client } = useSession();
  const qc = useQueryClient();
  const toast = useToast();
  const rolloutOn = showRollout(props.status, props.rel);
  const promoteOn = canPromote(props.status, props.rel);
  const rollout = useQuery({
    queryKey: ['release', 'rollout', props.ticketKey, props.rel.updatedAt],
    queryFn: () =>
      client.get<ReleaseRollout>(`/tickets/${encodeURIComponent(props.ticketKey)}/release/rollout`),
    enabled: rolloutOn || promoteOn,
    retry: false,
    staleTime: 0,
  });
  const [pick, setPick] = useState<string>('');
  const [ack, setAck] = useState(false);
  const [confirm, setConfirm] = useState<{ action: RolloutAction; fraction?: number } | null>(null);
  const [reauth, setReauth] = useState(false);
  const [promote, setPromote] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const cur = rollout.data ?? null;
  const btn = rolloutButtons(rollout.isError ? null : cur);
  const choices = nextPercents(cur?.userFraction ?? null);
  const chosen = pick !== '' ? Number(pick) : (choices[0] ?? 0);

  const run = async (): Promise<void> => {
    if (!confirm || !cur || busy) return;
    setBusy(true);
    setError(null);
    try {
      await client.post(
        `/tickets/${encodeURIComponent(props.ticketKey)}/release/rollout`,
        {
          action: confirm.action,
          ...(confirm.fraction !== undefined ? { userFraction: toFraction(confirm.fraction) } : {}),
          expected: { status: cur.status, userFraction: cur.userFraction },
        },
        { idempotency: newIdempotencyKey() },
      );
      toast.success(l.rolloutRequested);
      setConfirm(null);
      setAck(false);
      void qc.invalidateQueries({ queryKey: ['release'] });
      void qc.invalidateQueries({ queryKey: ['tickets'] });
    } catch (x) {
      if (isApiError(x) && x.code === 'reauth_required') {
        setConfirm(null);
        setReauth(true);
      } else {
        setConfirm(null);
        setError(isApiError(x) && x.code === 'stale_target' ? l.stale : errorText(x));
        void rollout.refetch();
      }
    } finally {
      setBusy(false);
    }
  };

  if (reauth) {
    return (
      <ReauthDialog
        client={client}
        onClose={() => setReauth(false)}
        onDone={() => setReauth(false)}
      />
    );
  }
  const label = (a: RolloutAction, f?: number): string =>
    a === 'increase'
      ? l.increase(f ?? 0)
      : a === 'halt'
        ? l.halt
        : a === 'resume'
          ? l.resume
          : l.complete;
  return (
    <div className="release-manage">
      <h2>{l.rolloutTitle}</h2>
      {rolloutOn ? (
        <>
          {rollout.isLoading ? <p role="status">{l.rolloutLoading}</p> : null}
          {rollout.isError ? (
            <p role="alert" className="notice notice-warn">
              {isApiError(rollout.error) && rollout.error.code === 'not_deployed'
                ? l.notDeployed
                : l.rolloutFailed}
            </p>
          ) : null}
          {cur ? (
            <p>
              {l.rolloutCurrent(
                l.rolloutStatus[cur.status] ?? cur.status,
                cur.status === 'inProgress' ? pctText(cur.userFraction) : '',
                new Date(cur.checkedAt).toLocaleTimeString('ko-KR'),
              )}
            </p>
          ) : null}
          <p className="muted">{l.guide24h}</p>
          <p className="muted">{l.guideRollout}</p>
          <label className="check">
            <input type="checkbox" checked={ack} onChange={(e) => setAck(e.target.checked)} />
            {l.rolloutChecked}
          </label>
          {error ? (
            <p role="alert" className="field-error">
              {error}
            </p>
          ) : null}
          <div className="btn-row">
            <label>
              <span className="visually-hidden">{l.increaseTo}</span>
              <select
                aria-label={l.increaseTo}
                value={String(chosen)}
                disabled={!btn.increase}
                onChange={(e) => setPick(e.target.value)}
              >
                {choices.map((p) => (
                  <option key={p} value={p}>
                    {p}%
                  </option>
                ))}
              </select>
            </label>{' '}
            <button
              type="button"
              className="btn"
              disabled={!btn.increase || !ack || busy}
              onClick={() => setConfirm({ action: 'increase', fraction: chosen })}
            >
              {l.increase(chosen)}
            </button>{' '}
            <button
              type="button"
              className="btn btn-danger"
              disabled={!btn.halt || busy}
              onClick={() => setConfirm({ action: 'halt' })}
            >
              {l.halt}
            </button>{' '}
            <button
              type="button"
              className="btn"
              disabled={!btn.resume || !ack || busy}
              onClick={() => setConfirm({ action: 'resume' })}
            >
              {l.resume}
            </button>{' '}
            <button
              type="button"
              className="btn"
              disabled={!btn.complete || !ack || busy}
              onClick={() => setConfirm({ action: 'complete' })}
            >
              {l.complete}
            </button>
          </div>
        </>
      ) : null}
      {props.pendingApprovalId ? (
        <p>
          <span className="notice">{l.pendingApproval}</span>{' '}
          <Link
            className="btn btn-small"
            to={`/t/${encodeURIComponent(props.ticketKey)}/approvals/${props.pendingApprovalId}`}
          >
            {l.openApproval}
          </Link>
        </p>
      ) : (
        <button
          type="button"
          className="btn"
          disabled={!higherTracks(props.rel.track ?? 'production').length}
          onClick={() => setPromote(true)}
        >
          {l.promote}
        </button>
      )}
      {confirm ? (
        <Dialog
          title={label(confirm.action, confirm.fraction)}
          onClose={() => setConfirm(null)}
          footer={
            <>
              <button type="button" className="btn" onClick={() => setConfirm(null)}>
                {l.cancel}
              </button>
              <button
                type="button"
                className="btn btn-primary"
                disabled={busy}
                onClick={() => void run()}
              >
                {l.confirm}
              </button>
            </>
          }
        >
          <p>{l.rolloutConfirm(label(confirm.action, confirm.fraction))}</p>
          {needsReauth(confirm.action) ? <p className="muted">{ko.auth.reauthIntro}</p> : null}
        </Dialog>
      ) : null}
      {promote ? (
        <PromoteDialog
          rel={props.rel}
          ticketKey={props.ticketKey}
          onClose={() => setPromote(false)}
          onDone={() => {
            setPromote(false);
            void qc.invalidateQueries({ queryKey: ['release'] });
            void qc.invalidateQueries({ queryKey: ['tickets'] });
          }}
        />
      ) : null}
    </div>
  );
}

function PromoteDialog(props: {
  rel: Release;
  ticketKey: string;
  onClose: () => void;
  onDone: () => void;
}): ReactNode {
  const { client } = useSession();
  const toast = useToast();
  const tracks = higherTracks(props.rel.track ?? 'production');
  const [track, setTrack] = useState(tracks[0] ?? 'production');
  const [percent, setPercent] = useState('10');
  const [notes, setNotes] = useState(props.rel.releaseNotes?.['ko-KR'] ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    if (busy) return;
    if (!notes.trim() || notes.length > NOTE_MAX) {
      setError(l.noteLimit);
      return;
    }
    const n = Number(percent);
    if (track === 'production' && !(n > 0 && n <= 100)) {
      setError(l.badPercent);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await client.post(
        `/tickets/${encodeURIComponent(props.ticketKey)}/release/promotions`,
        {
          track,
          ...(track === 'production' ? { userFraction: toFraction(n) } : {}),
          releaseNotes: { 'ko-KR': notes.trim() },
        },
        { idempotency: newIdempotencyKey() },
      );
      toast.success(l.promoteRequested);
      props.onDone();
    } catch (x) {
      setError(errorText(x));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog title={l.promoteTitle} onClose={props.onClose}>
      <form onSubmit={(e) => void submit(e)} noValidate>
        <div className="field">
          <label htmlFor="promo-track">{l.promoteTrack}</label>
          <select id="promo-track" value={track} onChange={(e) => setTrack(e.target.value)}>
            {tracks.map((t) => (
              <option key={t} value={t}>
                {t}
              </option>
            ))}
          </select>
        </div>
        {track === 'production' ? (
          <div className="field">
            <label htmlFor="promo-pct">{l.percent}</label>
            <input
              id="promo-pct"
              type="text"
              inputMode="numeric"
              value={percent}
              onChange={(e) => setPercent(e.target.value)}
            />
          </div>
        ) : null}
        <div className="field">
          <label htmlFor="promo-notes">{l.promoteNotes}</label>
          <textarea
            id="promo-notes"
            rows={3}
            maxLength={NOTE_MAX}
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
          />
        </div>
        {error ? (
          <p role="alert" className="field-error">
            {error}
          </p>
        ) : null}
        <button type="submit" className="btn btn-primary" disabled={busy}>
          {l.promoteSubmit}
        </button>
      </form>
    </Dialog>
  );
}
