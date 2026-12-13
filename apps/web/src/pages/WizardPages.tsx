import { useEffect, useRef, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { PROJECT_STACKS } from '@devserver/shared';
import { newIdempotencyKey } from '../api/client';
import { isApiError } from '../api/errors';
import type {
  DirectoryListing,
  ImportDetectResult,
  ProjectFull,
  SettingItem,
  TargetResult,
  WizardCancelPreview,
  WizardPreview,
  WizardStartResult,
  WizardStep,
  WizardStepState,
  WizardView,
} from '../api/types';
import { useSession } from '../auth/session';
import { Dialog } from '../components/Dialog';
import { ReauthDialog } from '../components/ReauthDialog';
import { ErrorState, Skeleton } from '../components/states';
import { useToast } from '../components/Toast';
import { ko } from '../messages/ko';
import { TargetResults, invalidateProjects, isReauthRequired } from './ProjectActions';
import {
  IMPORT_KEYS,
  ONBOARDING_KEYS,
  SKIPPABLE_KEYS,
  anyRunning,
  effectiveItems,
  firstIncompleteKey,
  suggestPrefix,
  suggestSlug,
  treeLines,
  validateBasic,
} from './wizard-model';

// 13 5.11·5.12절: 온보딩 마법사(S-11)와 import(S-12). 단계 상태는 서버가 갖고(AP-2),
// 화면은 첫 미완료 단계를 연다.

interface FrameStep {
  key: string;
  state?: WizardStepState;
}

function Frame(props: {
  title: string;
  steps: FrameStep[];
  currentKey: string;
  children: ReactNode;
  side?: ReactNode;
}): ReactNode {
  const idx = Math.max(
    0,
    props.steps.findIndex((s) => s.key === props.currentKey),
  );
  const total = props.steps.length;
  const mark = (s: FrameStep, i: number): string =>
    s.state === 'done' ? '✓' : s.state === 'skipped' ? '–' : i === idx ? '▶' : ' ';
  return (
    <section className="wizard">
      <div className="page-head">
        <h1>{props.title}</h1>
        <span className="wizard-count" aria-live="polite">
          {ko.wizard.progress(idx + 1, total)}
        </span>
      </div>
      <progress className="wizard-progress" max={total} value={idx + 1} aria-hidden="true" />
      <div className="wizard-body">
        <nav className="wizard-steps" aria-label={ko.wizard.stepList}>
          <ol>
            {props.steps.map((s, i) => (
              <li key={s.key} aria-current={i === idx ? 'step' : undefined}>
                <span aria-hidden="true">{mark(s, i)}</span> {i + 1}{' '}
                {ko.wizard.steps[s.key] ?? s.key}
                {s.state ? <span className="sr-only"> ({ko.wizard.state[s.state]})</span> : null}
              </li>
            ))}
          </ol>
        </nav>
        <div className="wizard-main">
          {props.children}
          {props.side}
        </div>
      </div>
    </section>
  );
}

function FieldError(props: { id: string; message?: string | undefined }): ReactNode {
  return props.message ? (
    <p id={props.id} role="alert" className="field-error">
      {props.message}
    </p>
  ) : null;
}

function detailMap(error: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (isApiError(error))
    for (const d of error.details) out[d.path.replace(/^set\./, '')] = d.message;
  return out;
}

// ───────── 새 프로젝트: 1단계 기본 정보 ─────────

export function NewProjectPage(): ReactNode {
  const { client } = useSession();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const keyRef = useRef<string | null>(null);
  const [name, setName] = useState('');
  const [slug, setSlug] = useState('');
  const [slugEdited, setSlugEdited] = useState(false);
  const [prefix, setPrefix] = useState('');
  const [prefixEdited, setPrefixEdited] = useState(false);
  const [stack, setStack] = useState('');
  const [description, setDescription] = useState('');
  const [local, setLocal] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  const onName = (v: string): void => {
    setName(v);
    if (!slugEdited) {
      const s = suggestSlug(v);
      setSlug(s);
      if (!prefixEdited) setPrefix(suggestPrefix(s));
    }
  };

  const submit = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    if (busy) return;
    const errs = validateBasic({ name, slug, stack, ticketPrefix: prefix });
    setLocal(errs);
    if (Object.keys(errs).length > 0) return;
    setBusy(true);
    setError(null);
    const key = keyRef.current ?? newIdempotencyKey();
    keyRef.current = key;
    try {
      const r = await client.post<WizardStartResult>(
        '/onboarding',
        { name: name.trim(), slug, description, stack, ticketPrefix: prefix },
        { idempotency: key },
      );
      keyRef.current = null;
      invalidateProjects(qc);
      navigate(`/projects/${encodeURIComponent(r.project.slug)}/setup`);
    } catch (err) {
      // 서버가 응답한 오류면 새 키로, 네트워크 오류면 같은 키로 다시 보낸다.
      if (!(isApiError(err) && err.isNetwork)) keyRef.current = null;
      setError(err);
    } finally {
      setBusy(false);
    }
  };

  const remote = detailMap(error);
  const err = (k: string): string | undefined => local[k] ?? remote[k];
  return (
    <Frame
      title={ko.wizard.newTitle}
      steps={ONBOARDING_KEYS.map((key) => ({ key }))}
      currentKey="basic"
    >
      <form className="form-narrow" onSubmit={(e) => void submit(e)} noValidate>
        <div className="field">
          <label htmlFor="wz-name">
            {ko.wizard.name}* ({ko.wizard.required})
          </label>
          <input id="wz-name" type="text" value={name} onChange={(e) => onName(e.target.value)} />
          <FieldError id="wz-name-err" message={err('name')} />
        </div>
        <div className="field">
          <label htmlFor="wz-slug">{ko.wizard.slug}*</label>
          <input
            id="wz-slug"
            type="text"
            value={slug}
            onChange={(e) => {
              setSlug(e.target.value);
              setSlugEdited(true);
            }}
          />
          <FieldError id="wz-slug-err" message={err('slug')} />
        </div>
        <div className="field">
          <label htmlFor="wz-stack">{ko.wizard.stack}*</label>
          <select id="wz-stack" value={stack} onChange={(e) => setStack(e.target.value)}>
            <option value="">-</option>
            {PROJECT_STACKS.map((s) => (
              <option key={s} value={s}>
                {ko.projects.stack[s]}
              </option>
            ))}
          </select>
          <FieldError id="wz-stack-err" message={err('stack')} />
        </div>
        <div className="field">
          <label htmlFor="wz-prefix">{ko.wizard.prefix}*</label>
          <input
            id="wz-prefix"
            type="text"
            value={prefix}
            onChange={(e) => {
              setPrefix(e.target.value.toUpperCase());
              setPrefixEdited(true);
            }}
          />
          <FieldError id="wz-prefix-err" message={err('ticketPrefix')} />
        </div>
        <div className="field">
          <label htmlFor="wz-desc">{ko.wizard.description}</label>
          <textarea
            id="wz-desc"
            rows={3}
            maxLength={500}
            value={description}
            onChange={(e) => setDescription(e.target.value)}
          />
        </div>
        {error && Object.keys(remote).length === 0 ? <ErrorState error={error} /> : null}
        <div className="form-actions">
          <Link className="btn" to="/projects">
            {ko.common.cancel}
          </Link>
          <button type="submit" className="btn btn-primary" disabled={busy}>
            {ko.wizard.start}
          </button>
        </div>
      </form>
    </Frame>
  );
}

// ───────── import: 1~3단계(등록 전까지 폴더에 쓰지 않는다) ─────────

const COMMAND_KEYS = [
  'setupCommand',
  'verifyCommand',
  'testCommand',
  'buildCommand',
  'deploy.buildCommand',
];

export function ImportPage(): ReactNode {
  const { client } = useSession();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const [stage, setStage] = useState<'select' | 'detect' | 'confirm'>('select');
  const [path, setPath] = useState('');
  const [browse, setBrowse] = useState<string | undefined>(undefined);
  const [detect, setDetect] = useState<ImportDetectResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [form, setForm] = useState({
    name: '',
    slug: '',
    stack: '',
    ticketPrefix: '',
    defaultBranch: '',
    description: '',
  });
  const [commands, setCommands] = useState<Record<string, string>>({});
  const [local, setLocal] = useState<Record<string, string>>({});
  const keyRef = useRef<string | null>(null);

  const dirs = useQuery({
    queryKey: ['system', 'directories', browse ?? ''],
    queryFn: () => client.get<DirectoryListing>('/system/directories', { path: browse }),
    retry: false,
  });

  const runDetect = async (): Promise<void> => {
    if (!path.trim() || busy) return;
    setBusy(true);
    setError(null);
    try {
      const r = await client.post<ImportDetectResult>('/import/detect', { path: path.trim() });
      setDetect(r);
      setForm({
        name: r.suggested.name,
        slug: r.suggested.slug,
        ticketPrefix: r.suggested.ticketPrefix,
        stack: r.detected.stack ?? '',
        defaultBranch: r.detected.defaultBranch ?? '',
        description: '',
      });
      setCommands(
        Object.fromEntries(
          COMMAND_KEYS.map((k) => [k, r.detected.commands?.[k] ?? '']).filter(([, v]) => v !== ''),
        ),
      );
      setStage('detect');
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };

  const register = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    if (busy || !detect) return;
    const errs = validateBasic(form);
    if (!form.defaultBranch.trim()) errs.defaultBranch = '기본 브랜치를 입력하세요';
    setLocal(errs);
    if (Object.keys(errs).length > 0) return;
    setBusy(true);
    setError(null);
    const key = keyRef.current ?? newIdempotencyKey();
    keyRef.current = key;
    const set = Object.fromEntries(Object.entries(commands).filter(([, v]) => v.trim() !== ''));
    try {
      const r = await client.post<WizardStartResult>(
        '/import',
        {
          path: detect.path,
          name: form.name.trim(),
          slug: form.slug,
          stack: form.stack,
          ticketPrefix: form.ticketPrefix,
          defaultBranch: form.defaultBranch.trim(),
          description: form.description,
          set,
        },
        { idempotency: key },
      );
      keyRef.current = null;
      invalidateProjects(qc);
      navigate(`/projects/${encodeURIComponent(r.project.slug)}/setup`);
    } catch (err) {
      if (!(isApiError(err) && err.isNetwork)) keyRef.current = null;
      setError(err);
    } finally {
      setBusy(false);
    }
  };

  const remote = detailMap(error);
  const fe = (k: string): string | undefined => local[k] ?? remote[k];
  const d = detect?.detected;
  const failed = (item: string): string | undefined =>
    detect?.errors.find((x) => x.item === item)?.reason;
  const mark = (item: string, has: boolean): ReactNode =>
    has ? (
      <span className="badge badge-info">{ko.importWiz.detected}</span>
    ) : failed(item) ? (
      <span className="muted">{ko.importWiz.detectFailed(failed(item) ?? '')}</span>
    ) : null;
  const setF = (k: keyof typeof form, v: string): void => setForm((f) => ({ ...f, [k]: v }));

  const steps = IMPORT_KEYS.map((key) => ({ key }));
  return (
    <Frame title={ko.wizard.importTitle} steps={steps} currentKey={stage}>
      {stage === 'select' ? (
        <div className="form-narrow">
          <h2>{ko.importWiz.selectTitle}</h2>
          <div className="field">
            <label htmlFor="imp-path">{ko.importWiz.path}</label>
            <input
              id="imp-path"
              type="text"
              value={path}
              onChange={(e) => setPath(e.target.value)}
              aria-describedby="imp-path-help"
            />
            <p id="imp-path-help" className="muted">
              {ko.importWiz.pathHelp}
            </p>
          </div>
          {dirs.data ? (
            <div role="group" aria-label={ko.importWiz.list}>
              <p className="muted">{dirs.data.path}</p>
              <ul className="file-list">
                {dirs.data.parent ? (
                  <li>
                    <button
                      type="button"
                      className="btn-link"
                      onClick={() => setBrowse(dirs.data?.parent ?? undefined)}
                    >
                      ▸ .. ({ko.importWiz.up})
                    </button>
                  </li>
                ) : null}
                {dirs.data.entries.map((en) => (
                  <li key={en.path}>
                    <button
                      type="button"
                      className="btn-link"
                      disabled={en.registeredProjectId !== null}
                      onClick={() => {
                        setPath(en.path);
                        setBrowse(en.path);
                      }}
                    >
                      ▸ {en.name}
                    </button>{' '}
                    {en.isGitRepo ? <span className="muted">{ko.importWiz.gitOk}</span> : null}{' '}
                    {en.registeredProjectId ? (
                      <span className="muted">{ko.importWiz.registered}</span>
                    ) : null}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
          {error ? <ErrorState error={error} /> : null}
          <div className="form-actions">
            <Link className="btn" to="/projects">
              {ko.common.cancel}
            </Link>
            <button
              type="button"
              className="btn btn-primary"
              disabled={busy || !path.trim()}
              onClick={() => void runDetect()}
            >
              {ko.importWiz.detect}
            </button>
          </div>
        </div>
      ) : null}

      {stage === 'detect' && d ? (
        <div className="form-narrow">
          <h2>{ko.importWiz.detectTitle}</h2>
          <p>{detect?.path}</p>
          <ul className="detect-list">
            <li>
              {ko.importWiz.git}: {d.git?.isRepo ? '✓' : '✗'}
            </li>
            <li>
              {ko.importWiz.origin}:{' '}
              {d.github ? `${d.github.owner}/${d.github.repo}` : (d.originUrl ?? '-')}
            </li>
            <li>
              {ko.importWiz.branch}: {d.defaultBranch ?? '-'}
            </li>
            {d.workingState ? (
              <li>{ko.importWiz.uncommitted(d.workingState.uncommittedCount)}</li>
            ) : null}
            <li>{ko.projects.stack[d.stack ?? ''] ?? failed('stack') ?? '-'}</li>
            <li>
              {d.claudeMd?.exists
                ? ko.importWiz.claudeMdLines(d.claudeMd.lines)
                : ko.importWiz.claudeMdNone}
            </li>
            {d.spec ? <li>{ko.importWiz.spec(d.spec.docCount)}</li> : null}
            {d.plan ? <li>{ko.importWiz.plan(d.plan.done, d.plan.done + d.plan.open)}</li> : null}
            {d.tasks ? <li>{ko.importWiz.tasks(d.tasks.open)}</li> : null}
          </ul>
          {detect?.errors.map((x) => (
            <p key={x.item} className="muted">
              {x.item}: {ko.importWiz.detectFailed(x.reason)}
            </p>
          ))}
          <div className="form-actions">
            <button type="button" className="btn" onClick={() => setStage('select')}>
              {ko.common.cancel}
            </button>
            <button type="button" className="btn btn-primary" onClick={() => setStage('confirm')}>
              {ko.wizard.next}
            </button>
          </div>
        </div>
      ) : null}

      {stage === 'confirm' ? (
        <form className="form-narrow" onSubmit={(e) => void register(e)} noValidate>
          <h2>{ko.importWiz.confirmTitle}</h2>
          <p className="muted">{ko.importWiz.existingFolderNote}</p>
          <div className="field">
            <label htmlFor="imp-name">{ko.wizard.name}*</label>
            <input
              id="imp-name"
              type="text"
              value={form.name}
              onChange={(e) => setF('name', e.target.value)}
            />
            <FieldError id="imp-name-err" message={fe('name')} />
          </div>
          <div className="field">
            <label htmlFor="imp-slug">{ko.wizard.slug}*</label>
            <input
              id="imp-slug"
              type="text"
              value={form.slug}
              onChange={(e) => setF('slug', e.target.value)}
            />
            <FieldError id="imp-slug-err" message={fe('slug')} />
          </div>
          <div className="field">
            <label htmlFor="imp-stack">
              {ko.wizard.stack}* {mark('stack', d?.stack != null)}
            </label>
            <select
              id="imp-stack"
              value={form.stack}
              onChange={(e) => setF('stack', e.target.value)}
            >
              <option value="">-</option>
              {PROJECT_STACKS.map((s) => (
                <option key={s} value={s}>
                  {ko.projects.stack[s]}
                </option>
              ))}
            </select>
            <FieldError id="imp-stack-err" message={fe('stack')} />
          </div>
          <div className="field">
            <label htmlFor="imp-prefix">{ko.wizard.prefix}*</label>
            <input
              id="imp-prefix"
              type="text"
              value={form.ticketPrefix}
              onChange={(e) => setF('ticketPrefix', e.target.value.toUpperCase())}
            />
            <FieldError id="imp-prefix-err" message={fe('ticketPrefix')} />
          </div>
          <div className="field">
            <label htmlFor="imp-branch">
              {ko.wizard.defaultBranch}* {mark('defaultBranch', d?.defaultBranch != null)}
            </label>
            <input
              id="imp-branch"
              type="text"
              value={form.defaultBranch}
              onChange={(e) => setF('defaultBranch', e.target.value)}
            />
            <FieldError id="imp-branch-err" message={fe('defaultBranch')} />
          </div>
          <div className="field">
            <label htmlFor="imp-desc">{ko.wizard.description}</label>
            <textarea
              id="imp-desc"
              rows={2}
              maxLength={500}
              value={form.description}
              onChange={(e) => setF('description', e.target.value)}
            />
          </div>
          <details>
            <summary>{ko.importWiz.commands}</summary>
            {COMMAND_KEYS.map((k) => (
              <div className="field" key={k}>
                <label htmlFor={`imp-cmd-${k}`}>
                  {k} {mark(k, Boolean(d?.commands?.[k]))}
                </label>
                <input
                  id={`imp-cmd-${k}`}
                  type="text"
                  value={commands[k] ?? ''}
                  onChange={(e) => setCommands((c) => ({ ...c, [k]: e.target.value }))}
                />
                <FieldError id={`imp-cmd-${k}-err`} message={remote[k]} />
              </div>
            ))}
          </details>
          {error && Object.keys(remote).length === 0 ? <ErrorState error={error} /> : null}
          <div className="form-actions">
            <button type="button" className="btn" onClick={() => setStage('detect')}>
              {ko.common.cancel}
            </button>
            <button type="submit" className="btn btn-primary" disabled={busy}>
              {ko.importWiz.register}
            </button>
          </div>
        </form>
      ) : null}
    </Frame>
  );
}

// ───────── 설정 마법사(4~6단계, import 4~5단계) ─────────

function stepOf(view: WizardView, key: string): WizardStep | undefined {
  return view.steps.find((s) => s.stepKey === key);
}

function asRecord(v: unknown): Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : {};
}

function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

/** 실패한 단계의 원인과 해결 안내를 입력 위에 보여 준다. */
function StepFailure(props: { step: WizardStep | undefined; localError?: unknown }): ReactNode {
  const msg = props.step?.state === 'failed' ? props.step.error : null;
  return (
    <>
      {msg ? (
        <div role="alert" className="notice notice-warn">
          <strong>{ko.wizard.failedHelp}</strong>
          <p>{msg}</p>
          {/gh|GitHub/.test(msg) ? <p>{ko.wizard.ghHelp}</p> : null}
        </div>
      ) : null}
      {props.localError ? <ErrorState error={props.localError} /> : null}
    </>
  );
}

function CancelWizardDialog(props: {
  slug: string;
  mode: 'onboarding' | 'import';
  onClose: () => void;
  onCanceled: () => void;
}): ReactNode {
  const { client } = useSession();
  const [deleteRepo, setDeleteRepo] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [reauth, setReauth] = useState(false);
  const [results, setResults] = useState<TargetResult[] | null>(null);
  const base = `/projects/${encodeURIComponent(props.slug)}/wizard`;
  const preview = useQuery({
    queryKey: ['wizard', props.slug, 'cancel-preview'],
    queryFn: () => client.get<WizardCancelPreview>(`${base}/cancel-preview`),
    gcTime: 0,
  });

  if (reauth) {
    return (
      <ReauthDialog
        client={client}
        onClose={() => setReauth(false)}
        onDone={() => setReauth(false)}
      />
    );
  }
  if (results) {
    return (
      <Dialog title={ko.wizard.cancelResults} onClose={props.onCanceled}>
        <TargetResults results={results} />
      </Dialog>
    );
  }
  const submit = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      const r = await client.post<{ results: TargetResult[] }>(
        `${base}/cancel`,
        { deleteRepo },
        { idempotency: true },
      );
      setResults(r.results);
    } catch (e) {
      if (isReauthRequired(e)) setReauth(true);
      else setError(e);
    } finally {
      setBusy(false);
    }
  };
  const arts = preview.data?.artifacts ?? [];
  return (
    <Dialog
      title={ko.wizard.cancelTitle}
      onClose={props.onClose}
      description={ko.wizard.cancelIntro}
      role="alertdialog"
      footer={
        <button
          type="button"
          className="btn btn-danger"
          disabled={busy || !preview.data}
          onClick={() => void submit()}
        >
          {ko.wizard.cancelConfirm}
        </button>
      }
    >
      {preview.isError ? (
        <ErrorState error={preview.error} onRetry={() => void preview.refetch()} />
      ) : null}
      {preview.data ? (
        arts.length === 0 ? (
          <p>{ko.wizard.nothing}</p>
        ) : (
          <ul>
            {arts.map((a) => (
              <li key={`${a.kind}:${a.ref}`}>
                <span className={a.willRevert ? 'badge badge-warn' : 'badge badge-outline'}>
                  {a.willRevert ? ko.wizard.willRevert : ko.wizard.willKeep}
                </span>{' '}
                {a.kind} {a.ref} <span className="muted">{a.reason}</span>
              </li>
            ))}
          </ul>
        )
      ) : null}
      <label className="check">
        <input
          type="checkbox"
          checked={deleteRepo}
          onChange={(e) => setDeleteRepo(e.target.checked)}
        />{' '}
        {ko.wizard.deleteRepo}
      </label>
      {error ? <ErrorState error={error} /> : null}
    </Dialog>
  );
}

export function SetupWizardPage(): ReactNode {
  const { p = '' } = useParams();
  const { client } = useSession();
  const qc = useQueryClient();
  const toast = useToast();
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [cancelOpen, setCancelOpen] = useState(false);
  const [finished, setFinished] = useState<ProjectFull | null>(null);
  const base = `/projects/${encodeURIComponent(p)}/wizard`;

  const wizard = useQuery({
    queryKey: ['wizard', p],
    queryFn: () => client.get<WizardView>(base),
    refetchInterval: (q) => (anyRunning(q.state.data?.steps) ? 3000 : false),
    enabled: finished === null,
  });
  const refresh = (): void => {
    void qc.invalidateQueries({ queryKey: ['wizard', p] });
    invalidateProjects(qc);
  };

  if (finished) {
    return (
      <section className="form-narrow">
        <h1>{ko.wizard.done}</h1>
        <p>{finished.name}</p>
        <div className="form-actions">
          <Link className="btn" to={`/p/${encodeURIComponent(finished.slug)}`}>
            {ko.wizard.toProject}
          </Link>
          <Link
            className="btn btn-primary"
            to={`/p/${encodeURIComponent(finished.slug)}/tickets/new?type=new_dev`}
          >
            {ko.wizard.firstTicket}
          </Link>
        </div>
      </section>
    );
  }
  if (wizard.isLoading) return <Skeleton lines={5} onRetry={() => void wizard.refetch()} />;
  if (wizard.isError || !wizard.data)
    return <ErrorState error={wizard.error} onRetry={() => void wizard.refetch()} />;

  const view = wizard.data;
  const keys = view.mode === 'import' ? IMPORT_KEYS : ONBOARDING_KEYS;
  const steps = keys.map((key) => ({ key, state: stepOf(view, key)?.state }));
  const currentKey = firstIncompleteKey(view.steps) ?? keys[0]!;
  const current = stepOf(view, currentKey);
  const running = current?.state === 'running';

  const call = async (fn: () => Promise<unknown>): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
      refresh();
    }
  };
  const run = (key: string, input: Record<string, unknown> = {}): Promise<void> =>
    call(() => client.post(`${base}/steps/${key}/run`, { input }, { idempotency: true }));
  const skip = (key: string): Promise<void> => call(() => client.post(`${base}/steps/${key}/skip`));
  const finish = (): Promise<void> =>
    call(async () => {
      const r = await client.post<ProjectFull>(`${base}/finish`, undefined, { idempotency: true });
      setFinished(r);
      toast.success(ko.wizard.done);
    });

  const stepProps = { view, current, busy: busy || running, run, skip, error, slug: p };
  const title = view.mode === 'import' ? ko.wizard.importTitle : ko.wizard.newTitle;
  const canSkip = SKIPPABLE_KEYS.includes(currentKey) && view.mode === 'onboarding';

  return (
    <Frame
      title={title}
      steps={steps}
      currentKey={currentKey}
      side={
        <div className="wizard-footer">
          <button type="button" className="btn" onClick={() => setCancelOpen(true)}>
            {ko.wizard.cancel}
          </button>
          {canSkip ? (
            <button
              type="button"
              className="btn"
              disabled={busy || running}
              onClick={() => void skip(currentKey)}
            >
              {ko.wizard.skip}
            </button>
          ) : null}
        </div>
      }
    >
      <h2>{ko.wizard.steps[currentKey] ?? currentKey}</h2>
      {view.toolWarnings.length > 0 ? (
        <div role="alert" className="notice notice-warn">
          <strong>{ko.wizard.toolWarnings}</strong>
          <ul>
            {view.toolWarnings.map((w) => (
              <li key={w}>{w}</li>
            ))}
          </ul>
        </div>
      ) : null}
      {currentKey === 'folder' ? <FolderStep {...stepProps} /> : null}
      {currentKey === 'claude_init' ? <ClaudeInitStep {...stepProps} /> : null}
      {currentKey === 'github' ? <GithubStep {...stepProps} /> : null}
      {currentKey === 'settings' ? <SettingsStep {...stepProps} /> : null}
      {currentKey === 'supplement' ? <SupplementStep {...stepProps} /> : null}
      {currentKey === 'finish' ? (
        <div>
          <p>{ko.wizard.finishIntro}</p>
          <ul>
            {view.steps
              .filter((s) => s.stepKey !== 'finish')
              .map((s) => (
                <li key={s.stepKey}>
                  {ko.wizard.steps[s.stepKey] ?? s.stepKey}: {ko.wizard.state[s.state]}
                </li>
              ))}
          </ul>
          {error ? <ErrorState error={error} /> : null}
          <div className="form-actions">
            <button
              type="button"
              className="btn btn-primary"
              disabled={busy}
              onClick={() => void finish()}
            >
              {ko.wizard.finish}
            </button>
          </div>
        </div>
      ) : null}
      {cancelOpen ? (
        <CancelWizardDialog
          slug={p}
          mode={view.mode}
          onClose={() => setCancelOpen(false)}
          onCanceled={() => {
            setCancelOpen(false);
            invalidateProjects(qc);
            navigate('/projects');
          }}
        />
      ) : null}
    </Frame>
  );
}

interface StepProps {
  view: WizardView;
  current: WizardStep | undefined;
  busy: boolean;
  run: (key: string, input?: Record<string, unknown>) => Promise<void>;
  skip: (key: string) => Promise<void>;
  error: unknown;
  slug: string;
}

function RunButton(props: {
  busy: boolean;
  failed: boolean;
  onClick: () => void;
  disabled?: boolean;
}): ReactNode {
  return (
    <button
      type="button"
      className="btn btn-primary"
      disabled={props.busy || props.disabled}
      onClick={props.onClick}
    >
      {props.failed ? ko.wizard.retry : ko.wizard.run}
    </button>
  );
}

// 2단계: 만들어질 파일 트리
function FolderStep(props: StepProps): ReactNode {
  const { client } = useSession();
  const preview = useQuery({
    queryKey: ['wizard', props.slug, 'preview', 'folder'],
    queryFn: () =>
      client.get<WizardPreview>(`/projects/${encodeURIComponent(props.slug)}/wizard/preview`, {
        step: 'folder',
      }),
  });
  const lines = treeLines(preview.data?.files.map((f) => f.path) ?? []);
  return (
    <div>
      <StepFailure step={props.current} localError={props.error} />
      <p>{ko.wizard.folderIntro}</p>
      {preview.isError ? (
        <ErrorState error={preview.error} onRetry={() => void preview.refetch()} />
      ) : null}
      {preview.data?.warnings.map((w) => (
        <p key={w} role="alert" className="field-error">
          {w}
        </p>
      ))}
      <pre className="code-block" aria-label={ko.wizard.steps.folder}>
        {lines.join('\n')}
      </pre>
      <div className="form-actions">
        <RunButton
          busy={props.busy}
          failed={props.current?.state === 'failed'}
          onClick={() => void props.run('folder')}
        />
      </div>
    </div>
  );
}

// 3단계: claude 초기화(입력값은 실패 뒤에도 유지)
function ClaudeInitStep(props: StepProps): ReactNode {
  const saved = asRecord(props.current?.input);
  const [desc, setDesc] = useState(str(saved.productDescription));
  const [constraints, setConstraints] = useState(str(saved.constraints));
  const [model, setModel] = useState(str(saved.model));
  const [localErr, setLocalErr] = useState<string | null>(null);
  const running = props.current?.state === 'running';

  const submit = (): void => {
    if (desc.trim().length < 20) {
      setLocalErr(ko.wizard.descTooShort);
      return;
    }
    setLocalErr(null);
    void props.run('claude_init', {
      productDescription: desc,
      ...(constraints.trim() ? { constraints } : {}),
      ...(model.trim() ? { model: model.trim() } : {}),
    });
  };
  return (
    <div>
      <StepFailure step={props.current} localError={props.error} />
      <div className="field">
        <label htmlFor="ci-desc">{ko.wizard.productDescription}*</label>
        <textarea
          id="ci-desc"
          rows={6}
          maxLength={4000}
          value={desc}
          onChange={(e) => setDesc(e.target.value)}
          disabled={running}
        />
        <span className="muted">{ko.wizard.counter(desc.length, 4000)}</span>
        <FieldError id="ci-desc-err" message={localErr ?? undefined} />
      </div>
      <div className="field">
        <label htmlFor="ci-constraints">{ko.wizard.constraints}</label>
        <textarea
          id="ci-constraints"
          rows={3}
          maxLength={2000}
          value={constraints}
          onChange={(e) => setConstraints(e.target.value)}
          disabled={running}
        />
      </div>
      <div className="field">
        <label htmlFor="ci-model">{ko.wizard.model}</label>
        <input
          id="ci-model"
          type="text"
          placeholder={ko.wizard.modelDefault}
          value={model}
          onChange={(e) => setModel(e.target.value)}
          disabled={running}
        />
      </div>
      {running ? (
        <p role="status">
          {ko.wizard.state.running} ● {ko.wizard.stepRunning}{' '}
          {props.view.setupTicketId ? (
            <Link to={`/t/${encodeURIComponent(props.view.setupTicketId)}`}>
              {ko.wizard.viewLog}
            </Link>
          ) : null}
        </p>
      ) : null}
      <div className="form-actions">
        <RunButton busy={props.busy} failed={props.current?.state === 'failed'} onClick={submit} />
      </div>
    </div>
  );
}

// 4단계: GitHub 저장소(기본 private)
function GithubStep(props: StepProps): ReactNode {
  const saved = asRecord(props.current?.input);
  const [owner, setOwner] = useState(str(saved.owner));
  const [name, setName] = useState(str(saved.name));
  const [visibility, setVisibility] = useState(str(saved.visibility) || 'private');
  const remote = detailMap(props.error);
  return (
    <div>
      <StepFailure
        step={props.current}
        localError={Object.keys(remote).length ? null : props.error}
      />
      <div className="field">
        <label htmlFor="gh-owner">{ko.wizard.owner}*</label>
        <input id="gh-owner" type="text" value={owner} onChange={(e) => setOwner(e.target.value)} />
        <FieldError id="gh-owner-err" message={remote.owner} />
      </div>
      <div className="field">
        <label htmlFor="gh-name">{ko.wizard.repoName}*</label>
        <input id="gh-name" type="text" value={name} onChange={(e) => setName(e.target.value)} />
        <FieldError id="gh-name-err" message={remote.name} />
      </div>
      <div className="field">
        <label htmlFor="gh-vis">{ko.wizard.visibility}</label>
        <select id="gh-vis" value={visibility} onChange={(e) => setVisibility(e.target.value)}>
          <option value="private">{ko.wizard.private}</option>
          <option value="public">{ko.wizard.public}</option>
        </select>
      </div>
      <div className="form-actions">
        <RunButton
          busy={props.busy}
          failed={props.current?.state === 'failed'}
          disabled={!owner.trim() || !name.trim()}
          onClick={() =>
            void props.run('github', { owner: owner.trim(), name: name.trim(), visibility })
          }
        />
      </div>
    </div>
  );
}

const WIZARD_SETTING_KEYS = [
  'setupCommand',
  'verifyCommand',
  'testCommand',
  'buildCommand',
  'git.defaultBranch',
];

// 5단계: 기타 설정(제안 적용 = 비어 있는 칸에 기본 제안값 채우기)
function SettingsStep(props: StepProps): ReactNode {
  const { client } = useSession();
  const q = useQuery({
    queryKey: ['settings', 'project', props.slug, 'wizard'],
    queryFn: () =>
      client.get<{ items: SettingItem[] }>(`/projects/${encodeURIComponent(props.slug)}/settings`),
  });
  const items = (q.data?.items ?? []).filter((i) => WIZARD_SETTING_KEYS.includes(i.key));
  const saved = asRecord(asRecord(props.current?.input).set);
  const [values, setValues] = useState<Record<string, string>>(
    Object.fromEntries(Object.entries(saved).map(([k, v]) => [k, str(v)])),
  );
  const shown = (i: SettingItem): string => values[i.key] ?? str(i.value);
  const apply = (): void =>
    setValues((cur) => {
      const next = { ...cur };
      for (const i of items) {
        if ((next[i.key] ?? str(i.value)) === '') next[i.key] = str(i.inheritedValue ?? i.value);
      }
      return next;
    });
  const remote = detailMap(props.error);
  return (
    <div>
      <StepFailure
        step={props.current}
        localError={Object.keys(remote).length ? null : props.error}
      />
      <p>{ko.wizard.settingsIntro}</p>
      {q.isError ? <ErrorState error={q.error} onRetry={() => void q.refetch()} /> : null}
      {items.map((i) => (
        <div className="field" key={i.key}>
          <label htmlFor={`ws-${i.key}`}>{i.key}</label>
          <input
            id={`ws-${i.key}`}
            type="text"
            value={shown(i)}
            onChange={(e) => setValues((v) => ({ ...v, [i.key]: e.target.value }))}
          />
          <FieldError id={`ws-${i.key}-err`} message={remote[i.key]} />
        </div>
      ))}
      <div className="form-actions">
        <button type="button" className="btn" onClick={apply}>
          {ko.wizard.applySuggestion}
        </button>
        <RunButton
          busy={props.busy}
          failed={props.current?.state === 'failed'}
          onClick={() =>
            void props.run('settings', {
              set: Object.fromEntries(
                items
                  .map((i) => [i.key, shown(i)] as const)
                  .filter(([k, v]) => v !== '' && v !== str(items.find((x) => x.key === k)?.value)),
              ),
            })
          }
        />
      </div>
    </div>
  );
}

// import 4단계: 선택 보완. 실행 전에는 폴더에 아무것도 쓰지 않는다(ND-1).
const SUPPLEMENT_ITEMS = ['git_init', 'standard_files', 'gitignore', 'claude_md', 'github_repo'];

function SupplementStep(props: StepProps): ReactNode {
  const { client } = useSession();
  const qc = useQueryClient();
  const slug = encodeURIComponent(props.slug);
  const project = useQuery({
    queryKey: ['project', props.slug],
    queryFn: () => client.get<ProjectFull>(`/projects/${slug}`),
  });
  const result = asRecord(props.view.supplement?.result);
  const draft = str(result.claudeMdDraft);
  const saved = asRecord(props.current?.input);
  const [selected, setSelected] = useState<string[]>(
    Array.isArray(saved.items) ? (saved.items as string[]) : [],
  );
  const [claudeMd, setClaudeMd] = useState(draft);
  const [gh, setGh] = useState({ owner: '', name: '', visibility: 'private' });
  const [drafting, setDrafting] = useState(false);
  const [previewItems, setPreviewItems] = useState<string | null>(null);
  const [localError, setLocalError] = useState<unknown>(null);

  useEffect(() => {
    if (draft) {
      setClaudeMd((cur) => (cur === '' ? draft : cur));
      setDrafting(false);
    }
  }, [draft]);

  const check = project.data?.checkResult;
  const gitInitRequired = check ? !check.isGitRepo : false;
  const locked = check?.scriptLocked === true;
  const items = effectiveItems(selected, gitInitRequired);
  const toggle = (k: string): void =>
    setSelected((s) => (s.includes(k) ? s.filter((x) => x !== k) : [...s, k]));

  const preview = useQuery({
    queryKey: ['wizard', props.slug, 'preview', 'supplement', previewItems],
    queryFn: () =>
      client.get<WizardPreview>(`/projects/${slug}/wizard/preview`, {
        step: 'supplement',
        items: previewItems ?? '',
      }),
    enabled: previewItems !== null,
    gcTime: 0,
  });

  const makeDraft = async (): Promise<void> => {
    setLocalError(null);
    setDrafting(true);
    try {
      await client.post(`/projects/${slug}/wizard/claude-md/draft`, undefined, {
        idempotency: true,
      });
      void qc.invalidateQueries({ queryKey: ['wizard', props.slug] });
    } catch (e) {
      setDrafting(false);
      setLocalError(e);
    }
  };

  // 초안이 생길 때까지 마법사 상태를 다시 읽는다.
  useEffect(() => {
    if (!drafting) return;
    const t = setInterval(
      () => void qc.invalidateQueries({ queryKey: ['wizard', props.slug] }),
      3000,
    );
    return () => clearInterval(t);
  }, [drafting, qc, props.slug]);

  const submit = (): void => {
    const input: Record<string, unknown> = { items };
    if (items.includes('claude_md') && claudeMd) input.claudeMdContent = claudeMd;
    if (items.includes('github_repo'))
      input.github = { ...gh, owner: gh.owner.trim(), name: gh.name.trim() };
    void props.run('supplement', input);
  };

  return (
    <div>
      <StepFailure step={props.current} localError={props.error ?? localError} />
      {props.current?.state === 'pending' || props.current?.state === 'failed' ? (
        <p className="muted">{ko.importWiz.notWrittenYet}</p>
      ) : null}
      {locked ? (
        <p role="alert" className="field-error">
          {ko.importWiz.scriptsRunning}
        </p>
      ) : null}
      <fieldset disabled={locked || props.busy}>
        <legend className="sr-only">{ko.importWiz.supplementTitle}</legend>
        {SUPPLEMENT_ITEMS.map((k) => {
          const forced = k === 'git_init' && gitInitRequired;
          return (
            <label className="check" key={k}>
              <input
                type="checkbox"
                checked={items.includes(k)}
                disabled={forced}
                onChange={() => toggle(k)}
              />{' '}
              {ko.importWiz.items[k]}
              {forced ? <span className="muted"> — {ko.importWiz.gitInitRequired}</span> : null}
            </label>
          );
        })}
        {items.includes('claude_md') ? (
          <div className="field">
            <button
              type="button"
              className="btn"
              disabled={drafting}
              onClick={() => void makeDraft()}
            >
              {drafting ? ko.importWiz.draftRunning : ko.importWiz.draft}
            </button>
            <label htmlFor="sup-claude-md">{ko.importWiz.draftEdit}</label>
            <textarea
              id="sup-claude-md"
              rows={8}
              value={claudeMd}
              onChange={(e) => setClaudeMd(e.target.value)}
            />
          </div>
        ) : null}
        {items.includes('github_repo') ? (
          <div className="field">
            <strong>{ko.importWiz.githubRepo}</strong>
            <label htmlFor="sup-gh-owner">{ko.wizard.owner}</label>
            <input
              id="sup-gh-owner"
              type="text"
              value={gh.owner}
              onChange={(e) => setGh({ ...gh, owner: e.target.value })}
            />
            <label htmlFor="sup-gh-name">{ko.wizard.repoName}</label>
            <input
              id="sup-gh-name"
              type="text"
              value={gh.name}
              onChange={(e) => setGh({ ...gh, name: e.target.value })}
            />
            <label htmlFor="sup-gh-vis">{ko.wizard.visibility}</label>
            <select
              id="sup-gh-vis"
              value={gh.visibility}
              onChange={(e) => setGh({ ...gh, visibility: e.target.value })}
            >
              <option value="private">{ko.wizard.private}</option>
              <option value="public">{ko.wizard.public}</option>
            </select>
          </div>
        ) : null}
      </fieldset>
      <button
        type="button"
        className="btn"
        disabled={items.length === 0}
        onClick={() => setPreviewItems(items.join(','))}
      >
        {ko.importWiz.previewFiles}
      </button>
      {previewItems !== null && preview.data ? (
        <div>
          {preview.data.warnings.map((w) => (
            <p key={w} role="alert" className="field-error">
              {w}
            </p>
          ))}
          <ul className="file-list">
            {preview.data.files.map((f) => (
              <li key={f.path}>
                <details>
                  <summary>
                    {f.path} ({ko.wizard.filesAction[f.action] ?? f.action})
                  </summary>
                  <pre className="code-block">{f.content}</pre>
                </details>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {previewItems !== null && preview.isError ? <ErrorState error={preview.error} /> : null}
      <div className="form-actions">
        <button
          type="button"
          className="btn"
          disabled={props.busy}
          onClick={() => void props.skip('supplement')}
        >
          {ko.wizard.skip}
        </button>
        <RunButton
          busy={props.busy}
          failed={props.current?.state === 'failed'}
          disabled={locked || items.length === 0}
          onClick={submit}
        />
      </div>
    </div>
  );
}
