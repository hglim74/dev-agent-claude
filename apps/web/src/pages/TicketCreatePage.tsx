import { useRef, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router';
import { useQueryClient } from '@tanstack/react-query';
import {
  CURRENT_MILESTONE,
  PRIORITIES,
  TICKET_LIMITS,
  TICKET_TYPE_LABELS,
  isTicketTypeSupported,
} from '@devserver/shared';
import type { Priority, TicketType } from '@devserver/shared';
import { newIdempotencyKey } from '../api/client';
import { isApiError } from '../api/errors';
import { qk } from '../api/query-keys';
import type { Ticket } from '../api/types';
import { useSession } from '../auth/session';
import { useDraft, loadDraft } from '../app/drafts';
import { ErrorState } from '../components/states';
import { useToast } from '../components/Toast';
import { ko } from '../messages/ko';
import { useProjectScope } from './common';

// 13 5.6절 티켓 생성(S-06). 필수는 유형과 제목뿐이다. 담당 역할·등급·생성 주체는 입력하지 않는다.

type CreateType = 'new_dev' | 'issue' | 'enhancement';
const CREATE_TYPES: CreateType[] = ['new_dev', 'issue', 'enhancement'];
const MAX_FILES = 10;
const MAX_FILE_BYTES = 20 * 1024 * 1024;

export function firstSupportedType(): CreateType {
  return CREATE_TYPES.find((t) => isTicketTypeSupported(t, CURRENT_MILESTONE)) ?? 'issue';
}

export function TicketCreatePage(): ReactNode {
  const { client } = useSession();
  const scope = useProjectScope();
  const navigate = useNavigate();
  const toast = useToast();
  const qc = useQueryClient();
  const { p } = useParams();
  const [search] = useSearchParams();

  const [projectSlug, setProjectSlug] = useState<string>(p ?? '');
  const [type, setType] = useState<CreateType>(() => {
    const t = search.get('type') as CreateType | null;
    return t && CREATE_TYPES.includes(t) && isTicketTypeSupported(t, CURRENT_MILESTONE)
      ? t
      : firstSupportedType();
  });
  const [title, setTitle] = useState(() => search.get('title') ?? loadDraft('ticket-new:title'));
  const [description, setDescription] = useState(
    () => search.get('description') ?? loadDraft('ticket-new:description'),
  );
  const [preview, setPreview] = useState(false);
  const [priority, setPriority] = useState<Priority>('medium');
  const [labelText, setLabelText] = useState('');
  const [stopAfterPlan, setStopAfterPlan] = useState(false);
  const [alwaysApproveSpec, setAlwaysApproveSpec] = useState(false);
  const [files, setFiles] = useState<File[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  const [localTitleError, setLocalTitleError] = useState(false);
  const keyRef = useRef<string | null>(null);

  const titleDraft = useDraft('ticket-new:title', title);
  const descDraft = useDraft('ticket-new:description', description);

  const selected = scope.projects.find((x) => x.slug === projectSlug) ?? null;
  const isSystem = selected?.isSystem === true;
  const fieldErrors = isApiError(error) && error.status === 400 ? error.details : [];
  const errorOf = (path: string): string | undefined =>
    fieldErrors.find((d) => d.path === path)?.message;
  const readOnly = isApiError(error) && error.code === 'project_not_active';

  const addFiles = (list: FileList | null): void => {
    if (!list) return;
    const next = [...files, ...Array.from(list)];
    if (next.length > MAX_FILES) return setFileError(ko.ticketForm.tooManyFiles);
    if (next.some((f) => f.size > MAX_FILE_BYTES)) return setFileError(ko.ticketForm.fileTooLarge);
    setFileError(null);
    setFiles(next);
  };

  const submit = async (e?: FormEvent): Promise<void> => {
    e?.preventDefault();
    if (busy) return;
    if (!title.trim()) {
      setLocalTitleError(true);
      return;
    }
    setLocalTitleError(false);
    if (!projectSlug) return;
    setBusy(true);
    setError(null);
    // 네트워크 오류로 "다시 보내기"를 할 때만 같은 키를 쓴다(4절 4항).
    const key = keyRef.current ?? newIdempotencyKey();
    keyRef.current = key;
    const payload = {
      type,
      title: title.trim(),
      description: description || undefined,
      priority,
      labels: labelText
        .split(',')
        .map((x) => x.trim())
        .filter(Boolean),
      stopAfterPlan: stopAfterPlan || undefined,
      alwaysApproveSpec: alwaysApproveSpec || undefined,
    };
    const path = `/projects/${encodeURIComponent(projectSlug)}/tickets`;
    try {
      let t: Ticket;
      if (files.length > 0) {
        const form = new FormData();
        form.append('payload', JSON.stringify(payload));
        for (const f of files) form.append('files', f);
        t = await client.postForm<Ticket>(path, form, { idempotency: key });
      } else {
        t = await client.post<Ticket>(path, payload, { idempotency: key });
      }
      keyRef.current = null;
      titleDraft.clear();
      descDraft.clear();
      void qc.invalidateQueries({ queryKey: qk.tickets });
      toast.success(ko.ticketForm.created(t.key));
      void navigate(`/t/${encodeURIComponent(t.key)}`);
    } catch (err) {
      if (!(isApiError(err) && err.isNetwork)) keyRef.current = null;
      setError(err);
    } finally {
      setBusy(false);
    }
  };
  const releasePath = projectSlug ? `/p/${encodeURIComponent(projectSlug)}/releases/new` : null;

  return (
    <section className="page ticket-create">
      <form className="form-narrow" onSubmit={(e) => void submit(e)} noValidate>
        <div className="page-head">
          <h1>{ko.ticketForm.title}</h1>
          <button type="submit" className="btn btn-primary only-mobile" disabled={busy}>
            {ko.ticketForm.submitShort}
          </button>
        </div>

        <label className="field">
          <span>{ko.ticketForm.project}</span>
          <select value={projectSlug} onChange={(e) => setProjectSlug(e.target.value)} required>
            <option value="" disabled>
              {ko.nav.projectPick}
            </option>
            {scope.projects
              .filter((x) => x.status === undefined || x.status === 'active')
              .map((x) => (
                <option key={x.id} value={x.slug}>
                  {x.name}
                </option>
              ))}
          </select>
        </label>

        <fieldset className="field type-field">
          <legend>{ko.ticketForm.type}</legend>
          {CREATE_TYPES.map((t) => {
            const supported = isTicketTypeSupported(t, CURRENT_MILESTONE);
            return (
              <label
                key={t}
                className="check"
                title={supported ? undefined : ko.ticketForm.unsupported}
              >
                <input
                  type="radio"
                  name="ticket-type"
                  value={t}
                  checked={type === t}
                  disabled={!supported}
                  onChange={() => setType(t)}
                />{' '}
                {TICKET_TYPE_LABELS[t as TicketType]}
                {supported ? '' : ` (${ko.ticketForm.unsupported})`}
              </label>
            );
          })}
          {releasePath && !isSystem ? (
            <Link to={releasePath} className="btn btn-link">
              {ko.ticketForm.releaseLink}
            </Link>
          ) : null}
        </fieldset>

        <label className="field">
          <span>{ko.ticketForm.ticketTitle} *</span>
          <input
            type="text"
            value={title}
            maxLength={TICKET_LIMITS.titleMax}
            onChange={(e) => setTitle(e.target.value)}
            aria-required="true"
            aria-invalid={localTitleError || errorOf('title') ? true : undefined}
            aria-describedby="title-help"
          />
          <span id="title-help" className="muted">
            {title.length}/{TICKET_LIMITS.titleMax}
            {localTitleError ? ` ${ko.ticketForm.titleRequired}` : ''}
            {errorOf('title') ? ` ${errorOf('title')}` : ''}
          </span>
        </label>

        <div className="field">
          <div className="tabs-inline" role="group" aria-label={ko.ticketForm.description}>
            <label htmlFor="ticket-desc">{ko.ticketForm.description}</label>
            <button
              type="button"
              className="btn btn-small"
              aria-pressed={!preview}
              onClick={() => setPreview(false)}
            >
              {ko.ticketForm.edit}
            </button>
            <button
              type="button"
              className="btn btn-small"
              aria-pressed={preview}
              onClick={() => setPreview(true)}
            >
              {ko.ticketForm.preview}
            </button>
          </div>
          {preview ? (
            <pre className="preview" aria-label={ko.ticketForm.preview}>
              {description}
            </pre>
          ) : (
            <textarea
              id="ticket-desc"
              rows={6}
              value={description}
              maxLength={TICKET_LIMITS.descriptionMax}
              onChange={(e) => setDescription(e.target.value)}
            />
          )}
          {errorOf('description') ? <span role="alert">{errorOf('description')}</span> : null}
        </div>

        <div className="field">
          <label htmlFor="ticket-files">{ko.ticketForm.attachments}</label>
          <input
            id="ticket-files"
            type="file"
            multiple
            accept="image/*,.txt,.md,.pdf,.log,.json"
            onChange={(e) => {
              addFiles(e.target.files);
              e.target.value = '';
            }}
          />
          <span className="muted">{ko.ticketForm.attachHint}</span>
          {fileError ? <span role="alert">{fileError}</span> : null}
          <ul className="file-list">
            {files.map((f, i) => (
              <li key={`${f.name}-${i}`}>
                {f.name}{' '}
                <button
                  type="button"
                  className="btn btn-small"
                  aria-label={`${f.name} ${ko.common.cancel}`}
                  onClick={() => setFiles(files.filter((_, j) => j !== i))}
                >
                  ✕
                </button>
              </li>
            ))}
          </ul>
        </div>

        <label className="field">
          <span>{ko.ticketForm.priority}</span>
          <select value={priority} onChange={(e) => setPriority(e.target.value as Priority)}>
            {PRIORITIES.map((v) => (
              <option key={v} value={v}>
                {ko.priority[v]}
              </option>
            ))}
          </select>
        </label>

        <details className="field">
          <summary>{ko.ticketForm.advanced}</summary>
          <label className="field">
            <span>{ko.ticketForm.labels}</span>
            <input type="text" value={labelText} onChange={(e) => setLabelText(e.target.value)} />
            {errorOf('labels') ? <span role="alert">{errorOf('labels')}</span> : null}
          </label>
          <label className="check">
            <input
              type="checkbox"
              checked={stopAfterPlan}
              onChange={(e) => setStopAfterPlan(e.target.checked)}
            />{' '}
            {ko.ticketForm.stopAfterPlan}
          </label>
          <label className="check">
            <input
              type="checkbox"
              checked={alwaysApproveSpec}
              onChange={(e) => setAlwaysApproveSpec(e.target.checked)}
            />{' '}
            {ko.ticketForm.alwaysApproveSpec}
          </label>
        </details>

        {error && fieldErrors.length === 0 ? (
          <ErrorState error={error} onRetry={readOnly ? undefined : () => void submit()} />
        ) : null}

        <div className="form-actions">
          <Link
            to={projectSlug ? `/p/${encodeURIComponent(projectSlug)}/tickets` : '/tickets'}
            className="btn"
          >
            {ko.ticketForm.close}
          </Link>
          <button type="submit" className="btn btn-primary" disabled={busy || !projectSlug}>
            {busy ? ko.ticketForm.submitting : ko.ticketForm.submit}
          </button>
        </div>
      </form>
    </section>
  );
}
