import { useMemo, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { PERSONA_IDS, PROJECT_STACKS, personaLabel } from '@devserver/shared';
import type { Persona } from '@devserver/shared';
import { isApiError } from '../api/errors';
import type { ApiRequestError } from '../api/errors';
import type { ProjectFull, SecretStatus, SettingItem } from '../api/types';
import { useSession } from '../auth/session';
import { SystemProjectBadge } from '../components/badges';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { ConflictNotice } from '../components/ConflictNotice';
import { ReauthDialog } from '../components/ReauthDialog';
import { ErrorState, Skeleton } from '../components/states';
import { useToast } from '../components/Toast';
import { ko } from '../messages/ko';
import {
  ArchiveDialog,
  DeleteDialog,
  invalidateProjects,
  isReauthRequired,
} from './ProjectActions';
import type { Draft, TabDef } from './settings-model';
import {
  GLOBAL_TABS,
  PROJECT_TABS,
  RESOURCE_GROUPS,
  buildPatch,
  displayValue,
  fieldErrorsFrom,
  itemsForTab,
  metaOf,
  resourceGroupOf,
  toRaw,
} from './settings-model';

// 13 5.13절 프로젝트·전역 설정(S-13·S-22): 키별 출처 배지와 상속(↺), 재인증 키 확인 창,
// 저장 실패 시 전체 미저장 안내와 항목별 오류.

type Layer = 'global' | 'project';

interface Loaded {
  items: SettingItem[];
  etag: string | null;
}

function ItemRow(props: {
  item: SettingItem;
  layer: Layer;
  draft: Draft | undefined;
  error: string | undefined;
  onChange: (d: Draft | undefined) => void;
}): ReactNode {
  const { item, layer, draft, error } = props;
  const meta = metaOf(item);
  const id = `set-${item.key}`;
  const inherit = draft?.inherit === true;
  const readOnly = item.locked || !item.overridable;
  const raw = inherit ? toRaw(meta, item.inheritedValue) : (draft?.raw ?? toRaw(meta, item.value));
  const canInherit = (item.source === layer || draft?.raw !== undefined) && !readOnly;
  const set = (v: string): void => props.onChange({ raw: v });
  const describedBy = error ? `${id}-err` : undefined;

  let input: ReactNode;
  if (meta.kind === 'bool') {
    input = (
      <input
        id={id}
        type="checkbox"
        checked={raw === 'true'}
        disabled={readOnly || inherit}
        onChange={(e) => set(String(e.target.checked))}
      />
    );
  } else if (meta.kind === 'enum') {
    input = (
      <select
        id={id}
        value={raw}
        disabled={readOnly || inherit}
        onChange={(e) => set(e.target.value)}
      >
        {(meta.options ?? []).map((o) => (
          <option key={o} value={o}>
            {o}
          </option>
        ))}
      </select>
    );
  } else if (meta.kind === 'lines' || meta.kind === 'textarea') {
    input = (
      <textarea
        id={id}
        rows={meta.kind === 'textarea' ? 5 : 3}
        value={raw}
        disabled={readOnly || inherit}
        aria-describedby={describedBy}
        onChange={(e) => set(e.target.value)}
      />
    );
  } else {
    input = (
      <input
        id={id}
        type={meta.kind === 'int' || meta.kind === 'number' ? 'number' : 'text'}
        step={meta.kind === 'number' ? 'any' : undefined}
        value={raw}
        disabled={readOnly || inherit}
        aria-describedby={describedBy}
        onChange={(e) => set(e.target.value)}
      />
    );
  }
  const source = inherit ? 'default' : item.source;

  return (
    <div className="settings-row">
      <div className="settings-key">
        <label htmlFor={id}>{item.key}</label>
        {item.requiresReauth ? (
          <span role="img" aria-label={ko.settings.reauthKey} title={ko.settings.reauthKey}>
            🔒
          </span>
        ) : null}
        {meta.kind === 'lines' ? <span className="muted"> ({ko.settings.linesHint})</span> : null}
      </div>
      <div className="settings-value">
        {input}
        {item.locked ? <p className="muted">{ko.settings.locked}</p> : null}
        {item.key === 'worktreeCopyFiles' ? (
          <p className="muted">{ko.settings.worktreeCopyWarn}</p>
        ) : null}
        {inherit ? (
          <p className="muted">{ko.settings.inheriting(displayValue(item.inheritedValue))}</p>
        ) : null}
        {error ? (
          <p id={`${id}-err`} role="alert" className="field-error">
            {error}
          </p>
        ) : null}
      </div>
      <div className="settings-meta">
        <span className="badge badge-outline">{ko.settings.sources[source] ?? source}</span>{' '}
        <span className="muted">{ko.settings.applyWhen[item.applies] ?? item.applies}</span>
        {canInherit ? (
          <button
            type="button"
            className="btn btn-small"
            aria-pressed={inherit}
            aria-label={`${item.key} ${ko.settings.inherit}`}
            title={ko.settings.inherit}
            onClick={() => props.onChange(inherit ? undefined : { inherit: true })}
          >
            ↺
          </button>
        ) : null}
      </div>
    </div>
  );
}

function ChangeConfirm(props: {
  changes: ReturnType<typeof buildPatch>['changes'];
  busy: boolean;
  error: unknown;
  onConfirm: () => void;
  onClose: () => void;
}): ReactNode {
  return (
    <ConfirmDialog
      title={ko.settings.confirmTitle}
      impact={ko.settings.confirmIntro}
      confirmLabel={ko.settings.save}
      busy={props.busy}
      onConfirm={props.onConfirm}
      onClose={props.onClose}
    >
      <table className="ticket-table">
        <thead>
          <tr>
            <th scope="col">{ko.settings.key}</th>
            <th scope="col">{ko.settings.before}</th>
            <th scope="col">{ko.settings.after}</th>
          </tr>
        </thead>
        <tbody>
          {props.changes.map((c) => (
            <tr key={c.key}>
              <td>
                {c.requiresReauth ? '🔒 ' : ''}
                {c.key}
              </td>
              <td>{displayValue(c.before, ko.settings.empty)}</td>
              <td>
                {displayValue(c.after, ko.settings.empty)}
                {c.inherit ? ` ${ko.settings.inheritedValue}` : ''}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {isApiError(props.error) && props.error.isConflict ? (
        <ConflictNotice error={props.error} />
      ) : props.error ? (
        <ErrorState error={props.error} />
      ) : null}
    </ConfirmDialog>
  );
}

/** 계층 한 곳의 설정 편집기. 탭마다 키 묶음을 그린다. */
function SettingsEditor(props: {
  layer: Layer;
  slug?: string;
  tab: TabDef;
  extra?: ReactNode;
}): ReactNode {
  const { client } = useSession();
  const qc = useQueryClient();
  const toast = useToast();
  const base =
    props.layer === 'global'
      ? '/settings'
      : `/projects/${encodeURIComponent(props.slug ?? '')}/settings`;
  const qkey = ['settings', props.layer, props.slug ?? ''];
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [serverErrors, setServerErrors] = useState<Record<string, string>>({});
  const [localErrors, setLocalErrors] = useState<Record<string, string>>({});
  const [confirm, setConfirm] = useState(false);
  const [reauth, setReauth] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  const q = useQuery({
    queryKey: qkey,
    queryFn: async (): Promise<Loaded> => {
      const r = await client.getWithEtag<{ items: SettingItem[] }>(base);
      return { items: r.data.items, etag: r.etag };
    },
  });
  const all = q.data?.items ?? [];
  const tabItems = useMemo(() => itemsForTab(props.tab, all), [props.tab, all]);
  const built = buildPatch(props.layer, tabItems, drafts);
  const dirty = built.changes.length > 0 || Object.keys(drafts).length > 0;

  if (q.isLoading) return <Skeleton lines={5} onRetry={() => void q.refetch()} />;
  if (q.isError) return <ErrorState error={q.error} onRetry={() => void q.refetch()} />;

  const setDraft = (key: string, d: Draft | undefined): void => {
    setDrafts((cur) => {
      const next = { ...cur };
      if (d) next[key] = d;
      else delete next[key];
      return next;
    });
    setLocalErrors((cur) => {
      const rest = { ...cur };
      delete rest[key];
      return rest;
    });
  };

  const send = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    setServerErrors({});
    try {
      await client.patch(
        base,
        { set: built.set, unset: built.unset },
        { ifMatch: q.data?.etag ?? undefined },
      );
      toast.success(ko.settings.saved);
      setDrafts({});
      setConfirm(false);
      void qc.invalidateQueries({ queryKey: ['settings'] });
    } catch (e) {
      if (isReauthRequired(e)) {
        setReauth(true);
      } else if (isApiError(e) && e.status === 400) {
        setServerErrors(fieldErrorsFrom(e.details));
        setError(e);
        setConfirm(false);
      } else {
        setError(e);
      }
    } finally {
      setBusy(false);
    }
  };

  const save = (): void => {
    setError(null);
    if (Object.keys(built.errors).length > 0) {
      setLocalErrors(built.errors);
      return;
    }
    setLocalErrors({});
    if (built.changes.length === 0) {
      toast.success(ko.settings.noChanges);
      return;
    }
    // 재인증 대상이 있으면 전후 값 확인 창을 거친다. 없으면 바로 저장한다.
    if (built.changes.some((c) => c.requiresReauth)) setConfirm(true);
    else void send();
  };

  if (reauth) {
    return (
      <ReauthDialog
        client={client}
        onClose={() => setReauth(false)}
        // 재인증 뒤 원래 요청을 자동 실행하지 않고 확인 창으로 돌아간다(4절 6항).
        onDone={() => {
          setReauth(false);
          setConfirm(true);
        }}
      />
    );
  }

  const groups = props.tab.id === 'resources' ? RESOURCE_GROUPS : null;
  const rows = (list: SettingItem[]): ReactNode =>
    list.map((item) => (
      <ItemRow
        key={item.key}
        item={item}
        layer={props.layer}
        draft={drafts[item.key]}
        error={localErrors[item.key] ?? serverErrors[item.key]}
        onChange={(d) => setDraft(item.key, d)}
      />
    ));

  const nonFieldError =
    error && !(isApiError(error) && error.status === 400 && Object.keys(serverErrors).length > 0);

  return (
    <div>
      {props.extra}
      {groups
        ? groups.map((g) => (
            <fieldset key={g} className="settings-group">
              <legend>{ko.settings.resourceGroups[g]}</legend>
              <p className="muted">{ko.settings.resourceOrder[g]}</p>
              {rows(tabItems.filter((i) => resourceGroupOf(i.key) === g))}
            </fieldset>
          ))
        : null}
      {!groups ? (
        tabItems.some((i) => i.key.startsWith('personas.')) ? (
          <>
            {rows(tabItems.filter((i) => !i.key.startsWith('personas.')))}
            <PersonaInstructions
              rows={rows}
              items={tabItems.filter((i) => i.key.startsWith('personas.'))}
            />
          </>
        ) : (
          rows(tabItems)
        )
      ) : null}
      {props.tab.id === 'notify' ? <p className="muted">{ko.settings.slackNotice}</p> : null}
      {props.tab.id === 'cleanup' || props.tab.id === 'selfHeal' ? (
        <p className="muted">{ko.settings.cleanupNote}</p>
      ) : null}
      {Object.keys(serverErrors).length > 0 ? (
        <p role="alert" className="field-error">
          {ko.settings.saveFailed}
        </p>
      ) : null}
      {nonFieldError && !confirm ? (
        isApiError(error) && error.isConflict ? (
          <ConflictNotice error={error as ApiRequestError} onRecheck={() => void q.refetch()} />
        ) : (
          <ErrorState error={error} />
        )
      ) : null}
      <div className="settings-actions">
        <button
          type="button"
          className="btn"
          disabled={!dirty || busy}
          onClick={() => setDrafts({})}
        >
          {ko.settings.revert}
        </button>
        <button type="button" className="btn btn-primary" disabled={!dirty || busy} onClick={save}>
          {ko.settings.save}
        </button>
      </div>
      {confirm ? (
        <ChangeConfirm
          changes={built.changes}
          busy={busy}
          error={error}
          onConfirm={() => void send()}
          onClose={() => setConfirm(false)}
        />
      ) : null}
    </div>
  );
}

interface PersonaInfo {
  id: string;
  name: string;
  instruction: string;
}

/** 역할별 추가 지침. `GET /personas`의 기본 지시문은 읽기 전용으로 접어 보여 준다(없으면 생략). */
function PersonaInstructions(props: {
  items: SettingItem[];
  rows: (list: SettingItem[]) => ReactNode;
}): ReactNode {
  const { client } = useSession();
  const personas = useQuery({
    queryKey: ['personas'],
    queryFn: () => client.get<{ items: PersonaInfo[] }>('/personas'),
    retry: false,
  });
  const byId = new Map((personas.data?.items ?? []).map((x) => [x.id, x]));
  return (
    <fieldset className="settings-group">
      <legend>{ko.settings.personas}</legend>
      {props.items.map((item) => {
        const id = item.key.split('.')[1] ?? '';
        const info = byId.get(id);
        return (
          <div key={item.key}>
            <h3>
              {info?.name ??
                ((PERSONA_IDS as readonly string[]).includes(id)
                  ? personaLabel(id as Persona)
                  : id)}
            </h3>
            {info?.instruction ? (
              <details>
                <summary>{ko.settings.personaDefault}</summary>
                <pre className="code-block">{info.instruction}</pre>
              </details>
            ) : null}
            {props.rows([item])}
          </div>
        );
      })}
    </fieldset>
  );
}

// ───────── 일반 탭(프로젝트 정보) ─────────

function GeneralTab(props: { project: ProjectFull }): ReactNode {
  const { client } = useSession();
  const qc = useQueryClient();
  const toast = useToast();
  const p = props.project;
  const [name, setName] = useState(p.name);
  const [description, setDescription] = useState(p.description);
  const [stack, setStack] = useState<string>(p.stack);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const dirty = name !== p.name || description !== p.description || stack !== p.stack;
  const fe = isApiError(error) ? fieldErrorsFrom(error.details) : {};

  const submit = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    if (busy || !dirty) return;
    setBusy(true);
    setError(null);
    try {
      await client.patch(
        `/projects/${encodeURIComponent(p.slug)}`,
        { name: name.trim(), description, stack },
        { ifMatch: p.etag },
      );
      toast.success(ko.settings.saved);
      invalidateProjects(qc);
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="form-narrow" onSubmit={(e) => void submit(e)} noValidate>
      <div className="field">
        <label htmlFor="pg-name">{ko.settings.nameLabel}</label>
        <input id="pg-name" type="text" value={name} onChange={(e) => setName(e.target.value)} />
        {fe.name ? (
          <p role="alert" className="field-error">
            {fe.name}
          </p>
        ) : null}
      </div>
      <div className="field">
        <label htmlFor="pg-desc">{ko.settings.descriptionLabel}</label>
        <textarea
          id="pg-desc"
          rows={3}
          maxLength={500}
          value={description}
          onChange={(e) => setDescription(e.target.value)}
        />
      </div>
      <div className="field">
        <label htmlFor="pg-stack">{ko.settings.stackLabel}</label>
        <select id="pg-stack" value={stack} onChange={(e) => setStack(e.target.value)}>
          {PROJECT_STACKS.map((s) => (
            <option key={s} value={s}>
              {ko.projects.stack[s]}
            </option>
          ))}
        </select>
      </div>
      <dl className="readonly-list">
        <dt>{ko.settings.slugLabel}</dt>
        <dd>{p.slug}</dd>
        <dt>{ko.settings.prefixLabel}</dt>
        <dd>{p.ticketPrefix}</dd>
        <dt>{ko.settings.folderLabel}</dt>
        <dd>{p.folderPath}</dd>
      </dl>
      {isApiError(error) && error.isConflict ? (
        <ConflictNotice error={error} />
      ) : error && Object.keys(fe).length === 0 ? (
        <ErrorState error={error} />
      ) : null}
      <div className="form-actions">
        <button type="submit" className="btn btn-primary" disabled={!dirty || busy}>
          {ko.settings.saveProject}
        </button>
      </div>
    </form>
  );
}

// ───────── 저장소 탭(원격·폴더 점검) ─────────

function RepoInfo(props: { project: ProjectFull }): ReactNode {
  const { client } = useSession();
  const qc = useQueryClient();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const p = props.project;
  const recheck = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      await client.post(`/projects/${encodeURIComponent(p.slug)}/check`);
      toast.success(ko.projects.checkDone);
      invalidateProjects(qc);
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="settings-group">
      <h3>{ko.settings.originTitle}</h3>
      <p>{p.originUrl ?? ko.settings.originNone}</p>
      <p className="muted">{ko.settings.originChange}</p>
      <h3>{ko.settings.folderCheck}</h3>
      {p.checkResult?.warnings.length ? (
        <ul>
          {p.checkResult.warnings.map((w) => (
            <li key={w}>{w}</li>
          ))}
        </ul>
      ) : null}
      <button type="button" className="btn" disabled={busy} onClick={() => void recheck()}>
        {ko.projects.recheck}
      </button>
      {error ? <ErrorState error={error} /> : null}
    </div>
  );
}

// ───────── 배포 탭: 비밀값 상태·등록·삭제(재인증)·연결 확인 ─────────

const FILE_SECRETS = ['android_keystore', 'play_service_account'];

function DeploySecrets(props: { slug: string }): ReactNode {
  const { client } = useSession();
  const qc = useQueryClient();
  const toast = useToast();
  const base = `/projects/${encodeURIComponent(props.slug)}`;
  const q = useQuery({
    queryKey: ['settings', 'secrets', props.slug],
    queryFn: () => client.get<{ items: SecretStatus[] }>(`${base}/secrets`),
  });
  const [editing, setEditing] = useState<string | null>(null);
  const [value, setValue] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [reauth, setReauth] = useState(false);
  const [pending, setPending] = useState<{ kind: 'put' | 'delete'; name: string } | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [check, setCheck] = useState<
    { item: string; ok: boolean; message: string; guideId?: string }[] | null
  >(null);
  const [checkError, setCheckError] = useState<unknown>(null);

  const run = async (kind: 'put' | 'delete', name: string): Promise<void> => {
    setError(null);
    try {
      const path = `${base}/secrets/${encodeURIComponent(name)}`;
      if (kind === 'delete') await client.delete(path);
      else if (file) {
        const form = new FormData();
        form.append('files', file);
        await client.request('PUT', path, { form });
      } else await client.put(path, { value });
      toast.success(ko.settings.saved);
      setEditing(null);
      setValue('');
      setFile(null);
      void qc.invalidateQueries({ queryKey: ['settings', 'secrets'] });
    } catch (e) {
      if (isReauthRequired(e)) {
        setPending({ kind, name });
        setReauth(true);
      } else setError(e);
    }
  };

  const connection = async (): Promise<void> => {
    setCheckError(null);
    try {
      const r = await client.post<{
        items: { item: string; ok: boolean; message: string; guideId?: string }[];
      }>(`${base}/deploy/check`);
      setCheck(r.items);
    } catch (e) {
      setCheckError(e);
    }
  };

  if (reauth) {
    return (
      <ReauthDialog
        client={client}
        onClose={() => setReauth(false)}
        onDone={() => {
          setReauth(false);
          if (pending) setEditing(pending.name);
        }}
      />
    );
  }

  return (
    <div className="settings-group">
      <h3>{ko.settings.secrets}</h3>
      {q.isError ? <ErrorState error={q.error} onRetry={() => void q.refetch()} /> : null}
      <ul className="secret-list">
        {(q.data?.items ?? []).map((s) => (
          <li key={s.name}>
            <strong>{s.name}</strong>{' '}
            <span className={s.configured ? 'badge badge-ok' : 'badge badge-outline'}>
              {s.configured ? ko.settings.secretConfigured : ko.settings.secretMissing}
            </span>
            {s.certSha256 ? (
              <span className="muted">
                {' '}
                {ko.settings.certFingerprint}: <code>{s.certSha256}</code>
              </span>
            ) : null}{' '}
            <button
              type="button"
              className="btn btn-small"
              onClick={() => setEditing(editing === s.name ? null : s.name)}
            >
              {ko.settings.secretPut}
            </button>
            {s.configured ? (
              <button
                type="button"
                className="btn btn-small btn-danger"
                onClick={() => void run('delete', s.name)}
              >
                {ko.settings.secretDelete}
              </button>
            ) : null}
            {editing === s.name ? (
              <div className="field">
                {FILE_SECRETS.includes(s.name) ? (
                  <>
                    <label htmlFor={`sec-file-${s.name}`}>{ko.settings.secretFile}</label>
                    <input
                      id={`sec-file-${s.name}`}
                      type="file"
                      onChange={(e) => setFile(e.target.files?.[0] ?? null)}
                    />
                  </>
                ) : (
                  <>
                    <label htmlFor={`sec-val-${s.name}`}>{ko.settings.secretValue}</label>
                    <input
                      id={`sec-val-${s.name}`}
                      type="password"
                      autoComplete="off"
                      value={value}
                      onChange={(e) => setValue(e.target.value)}
                    />
                  </>
                )}
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={FILE_SECRETS.includes(s.name) ? !file : value === ''}
                  onClick={() => void run('put', s.name)}
                >
                  {ko.settings.secretPut}
                </button>
              </div>
            ) : null}
          </li>
        ))}
      </ul>
      {error ? <ErrorState error={error} /> : null}
      <p className="muted">{ko.settings.keystoreBackup}</p>
      <button type="button" className="btn" onClick={() => void connection()}>
        {ko.settings.connectionCheck}
      </button>
      {checkError ? (
        isApiError(checkError) && checkError.status === 404 ? (
          <p className="muted">{ko.settings.connectionUnavailable}</p>
        ) : (
          <ErrorState error={checkError} />
        )
      ) : null}
      {check ? (
        <ul>
          {check.map((c) => (
            <li key={c.item}>
              {c.ok ? '✓' : '✗'} {c.item}: {c.message}
              {c.guideId ? (
                <>
                  {' '}
                  <a href={`/docs/${c.guideId}`}>{c.guideId}</a>
                </>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

// ───────── 위험 구역 ─────────

function DangerZone(props: { project: ProjectFull }): ReactNode {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const { client } = useSession();
  const [archive, setArchive] = useState(false);
  const [del, setDel] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const p = props.project;
  const unarchive = async (): Promise<void> => {
    try {
      await client.post(`/projects/${encodeURIComponent(p.slug)}/unarchive`);
      invalidateProjects(qc);
    } catch (e) {
      setError(e);
    }
  };
  return (
    <div className="settings-group">
      <h3>{ko.settings.dangerTitle}</h3>
      {p.status === 'archived' ? (
        <>
          <p>{ko.settings.archivedState}</p>
          <button type="button" className="btn" onClick={() => void unarchive()}>
            {ko.projects.unarchive}
          </button>
        </>
      ) : p.status === 'active' ? (
        <button type="button" className="btn" onClick={() => setArchive(true)}>
          {ko.projects.archive}
        </button>
      ) : null}{' '}
      <button type="button" className="btn btn-danger" onClick={() => setDel(true)}>
        {ko.projects.delete}
      </button>
      {error ? <ErrorState error={error} /> : null}
      {archive ? <ArchiveDialog project={p} onClose={() => setArchive(false)} /> : null}
      {del ? (
        <DeleteDialog
          project={p}
          onClose={() => setDel(false)}
          onDeleted={() => navigate('/projects')}
        />
      ) : null}
    </div>
  );
}

// ───────── 탭 틀 ─────────

function TabBar(props: {
  tabs: readonly TabDef[];
  current: string;
  onSelect: (id: string) => void;
}): ReactNode {
  return (
    <div role="tablist" className="tabs" aria-label={ko.nav.settings}>
      {props.tabs.map((t) => (
        <button
          key={t.id}
          type="button"
          role="tab"
          id={`tab-${t.id}`}
          aria-selected={props.current === t.id}
          aria-controls="settings-panel"
          className="tab"
          onClick={() => props.onSelect(t.id)}
        >
          {ko.settings.tabs[t.id] ?? t.id}
        </button>
      ))}
    </div>
  );
}

function useTab(tabs: readonly TabDef[]): [TabDef, (id: string) => void] {
  const [search, setSearch] = useSearchParams();
  const wanted = search.get('tab');
  const tab = tabs.find((t) => t.id === wanted) ?? tabs[0]!;
  return [tab, (id) => setSearch({ tab: id }, { replace: true })];
}

export function ProjectSettingsPage(): ReactNode {
  const { p = '' } = useParams();
  const { client } = useSession();
  const project = useQuery({
    queryKey: ['project', p],
    queryFn: () => client.get<ProjectFull>(`/projects/${encodeURIComponent(p)}`),
  });
  const system = project.data?.isSystem === true;
  const tabs = system ? PROJECT_TABS.filter((t) => t.id !== 'danger') : PROJECT_TABS;
  const [tab, select] = useTab(tabs);

  if (project.isLoading) return <Skeleton lines={5} onRetry={() => void project.refetch()} />;
  if (project.isError || !project.data)
    return <ErrorState error={project.error} onRetry={() => void project.refetch()} />;
  const pr = project.data;
  const readOnly = pr.status === 'archived';

  return (
    <section>
      <div className="page-head">
        <h1>
          {ko.settings.projectTitle}: {pr.name}
        </h1>
        {pr.isSystem ? <SystemProjectBadge /> : null}
        {readOnly ? (
          <span className="badge badge-outline">{ko.projects.status.archived}</span>
        ) : null}
      </div>
      <TabBar tabs={tabs} current={tab.id} onSelect={select} />
      <div id="settings-panel" role="tabpanel" aria-labelledby={`tab-${tab.id}`}>
        {tab.custom === 'general' ? <GeneralTab key={pr.etag} project={pr} /> : null}
        {tab.custom === 'danger' ? <DangerZone project={pr} /> : null}
        {!tab.custom ? (
          <SettingsEditor
            key={tab.id}
            layer="project"
            slug={pr.slug}
            tab={tab}
            extra={
              <>
                {tab.id === 'deploy' ? <DeploySecrets slug={pr.slug} /> : null}
                {tab.id === 'repo' ? <RepoInfo project={pr} /> : null}
              </>
            }
          />
        ) : null}
      </div>
    </section>
  );
}

export function GlobalSettingsPage(): ReactNode {
  const [tab, select] = useTab(GLOBAL_TABS);
  return (
    <section>
      <div className="page-head">
        <h1>{ko.settings.globalTitle}</h1>
      </div>
      <TabBar tabs={GLOBAL_TABS} current={tab.id} onSelect={select} />
      <div id="settings-panel" role="tabpanel" aria-labelledby={`tab-${tab.id}`}>
        <SettingsEditor key={tab.id} layer="global" tab={tab} />
      </div>
    </section>
  );
}
