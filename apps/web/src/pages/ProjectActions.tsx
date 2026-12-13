import { useState } from 'react';
import type { ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { isApiError } from '../api/errors';
import { qk } from '../api/query-keys';
import type { DeletionPreview, ProjectFull, TargetResult } from '../api/types';
import { useSession } from '../auth/session';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { ConflictNotice } from '../components/ConflictNotice';
import { Dialog } from '../components/Dialog';
import { ReauthDialog } from '../components/ReauthDialog';
import { ErrorState } from '../components/states';
import { useToast } from '../components/Toast';
import { ko } from '../messages/ko';

// 13 5.10·5.13절: 보관·삭제 대화상자. 목록과 설정의 위험 구역이 함께 쓴다.

export function invalidateProjects(qc: ReturnType<typeof useQueryClient>): void {
  void qc.invalidateQueries({ queryKey: qk.projects });
  void qc.invalidateQueries({ queryKey: ['project'] });
}

export function isReauthRequired(e: unknown): boolean {
  return isApiError(e) && e.status === 403 && e.code === 'reauth_required';
}

/** 대상별 결과 목록(삭제·마법사 취소 공통). 실패 항목은 수동 삭제 URL을 보여 준다. */
export function TargetResults(props: { results: TargetResult[] }): ReactNode {
  return (
    <ul className="result-list">
      {props.results.map((r) => (
        <li key={r.target}>
          <strong>{ko.deletion.targets[r.target] ?? r.target}</strong>{' '}
          <span className={r.ok ? 'badge badge-ok' : 'badge badge-danger'}>
            {r.ok ? ko.deletion.ok : ko.deletion.fail}
          </span>{' '}
          <span>{r.message}</span>
          {r.manualUrl ? (
            <>
              {' '}
              <a href={r.manualUrl} target="_blank" rel="noopener noreferrer">
                {ko.deletion.manual}
              </a>
            </>
          ) : null}
        </li>
      ))}
    </ul>
  );
}

export function ArchiveDialog(props: { project: ProjectFull; onClose: () => void }): ReactNode {
  const { client } = useSession();
  const qc = useQueryClient();
  const toast = useToast();
  const [stopRunning, setStopRunning] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  const confirm = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      await client.post(
        `/projects/${encodeURIComponent(props.project.slug)}/archive`,
        { stopRunning },
        { idempotency: true },
      );
      toast.success(`${props.project.name}: ${ko.projects.archive}`);
      invalidateProjects(qc);
      props.onClose();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };

  return (
    <ConfirmDialog
      title={ko.projects.archiveTitle}
      impact={ko.projects.archiveBody(props.project.name)}
      confirmLabel={ko.projects.archiveConfirm}
      busy={busy}
      onConfirm={() => void confirm()}
      onClose={props.onClose}
    >
      <label className="check">
        <input
          type="checkbox"
          checked={stopRunning}
          onChange={(e) => setStopRunning(e.target.checked)}
        />{' '}
        {ko.projects.stopRunning}
      </label>
      {error ? <ErrorState error={error} /> : null}
    </ConfirmDialog>
  );
}

export function DeleteDialog(props: {
  project: ProjectFull;
  onClose: () => void;
  onDeleted?: () => void;
}): ReactNode {
  const { client } = useSession();
  const qc = useQueryClient();
  const slug = props.project.slug;
  const [deleteFolder, setDeleteFolder] = useState(false);
  const [deleteRepo, setDeleteRepo] = useState(false);
  const [typed, setTyped] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [reauth, setReauth] = useState(false);
  const [results, setResults] = useState<TargetResult[] | null>(null);

  const preview = useQuery({
    queryKey: ['project', slug, 'deletion-preview'],
    queryFn: () =>
      client.get<DeletionPreview>(`/projects/${encodeURIComponent(slug)}/deletion-preview`),
    gcTime: 0,
  });

  if (reauth) {
    return (
      <ReauthDialog
        client={client}
        onClose={() => setReauth(false)}
        // 재인증 뒤 요청을 자동 실행하지 않고 확인 창으로 돌아간다(4절 6항).
        onDone={() => setReauth(false)}
      />
    );
  }

  const close = (): void => {
    if (results) {
      invalidateProjects(qc);
      props.onDeleted?.();
    }
    props.onClose();
  };

  if (results) {
    return (
      <Dialog title={ko.deletion.results} onClose={close}>
        <TargetResults results={results} />
      </Dialog>
    );
  }

  const p = preview.data;
  const submit = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      const r = await client.post<{ results: TargetResult[] }>(
        `/projects/${encodeURIComponent(slug)}/delete`,
        { confirmSlug: typed, deleteFolder, deleteRepo },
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

  return (
    <Dialog
      title={ko.deletion.title}
      onClose={close}
      description={
        p
          ? ko.deletion.impact(p.uncommittedCount, p.unpushedCommitCount, p.unmergedBranchCount)
          : ko.deletion.intro
      }
      role="alertdialog"
      footer={
        <button
          type="button"
          className="btn btn-danger"
          disabled={busy || !p || typed !== slug}
          onClick={() => void submit()}
        >
          {ko.deletion.confirm}
        </button>
      }
    >
      {preview.isError ? (
        <ErrorState error={preview.error} onRetry={() => void preview.refetch()} />
      ) : null}
      {p ? (
        <>
          <p>{ko.deletion.intro}</p>
          <label className="check">
            <input type="checkbox" checked disabled /> {ko.deletion.registration}
          </label>
          <label className="check">
            <input
              type="checkbox"
              checked={deleteFolder}
              disabled={!p.canDeleteFolder}
              onChange={(e) => setDeleteFolder(e.target.checked)}
            />{' '}
            {ko.deletion.folder(p.folderPath)}
          </label>
          {!p.canDeleteFolder && p.folderBlockReason ? (
            <p className="muted">{p.folderBlockReason}</p>
          ) : null}
          {p.repo ? (
            <>
              <label className="check">
                <input
                  type="checkbox"
                  checked={deleteRepo}
                  disabled={!p.canDeleteRepo}
                  onChange={(e) => setDeleteRepo(e.target.checked)}
                />{' '}
                {ko.deletion.repo(p.repo)}
              </label>
              {!p.canDeleteRepo && p.repoBlockReason ? (
                <p className="muted">{p.repoBlockReason}</p>
              ) : null}
            </>
          ) : null}
          {deleteFolder || deleteRepo ? <p className="muted">{ko.deletion.reauthNote}</p> : null}
          <div className="field">
            <label htmlFor="delete-slug">{ko.deletion.typeSlug(slug)}</label>
            <input
              id="delete-slug"
              type="text"
              autoComplete="off"
              value={typed}
              onChange={(e) => setTyped(e.target.value)}
            />
          </div>
        </>
      ) : null}
      {isApiError(error) && error.isConflict ? (
        <ConflictNotice error={error} />
      ) : error ? (
        <ErrorState error={error} />
      ) : null}
    </Dialog>
  );
}
