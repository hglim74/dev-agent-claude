import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { Link } from 'react-router';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { qk } from '../api/query-keys';
import type { ProjectFull } from '../api/types';
import { useSession } from '../auth/session';
import { SystemProjectBadge } from '../components/badges';
import { EmptyState, ErrorState, Skeleton } from '../components/states';
import { useToast } from '../components/Toast';
import { ko } from '../messages/ko';
import { TimeText, useNow } from './common';
import { ArchiveDialog, DeleteDialog, invalidateProjects } from './ProjectActions';

// 13 5.10절 프로젝트 목록(S-10). 한 DOM의 표를 767px 이하에서 CSS로 카드로 바꾼다.

export function githubText(p: Pick<ProjectFull, 'githubOwner' | 'githubRepo'>): string {
  return p.githubOwner && p.githubRepo ? `${p.githubOwner}/${p.githubRepo}` : ko.projects.noRemote;
}

function RowActions(props: {
  project: ProjectFull;
  onArchive: () => void;
  onDelete: () => void;
}): ReactNode {
  const { client } = useSession();
  const qc = useQueryClient();
  const toast = useToast();
  const p = props.project;
  const slug = encodeURIComponent(p.slug);

  const unarchive = async (): Promise<void> => {
    try {
      await client.post(`/projects/${slug}/unarchive`);
      invalidateProjects(qc);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : ko.states.networkError);
    }
  };
  const recheck = async (): Promise<void> => {
    try {
      await client.post(`/projects/${slug}/check`);
      toast.success(ko.projects.checkDone);
      invalidateProjects(qc);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : ko.states.networkError);
    }
  };

  return (
    <div className="row-actions" role="group" aria-label={`${p.name} ${ko.projects.actionsLabel}`}>
      <Link className="btn btn-small" to={`/p/${slug}/settings`}>
        {ko.projects.settings}
      </Link>
      {p.status === 'setup' && !p.isSystem ? (
        <Link className="btn btn-small btn-primary" to={`/projects/${slug}/setup`}>
          {ko.projects.continueWizard}
        </Link>
      ) : null}
      {p.status === 'setup' && p.isSystem ? (
        <button type="button" className="btn btn-small" onClick={() => void recheck()}>
          {ko.projects.recheck}
        </button>
      ) : null}
      {!p.isSystem && p.status === 'active' ? (
        <>
          <Link className="btn btn-small" to={`/p/${slug}/releases/new`}>
            {ko.projects.release}
          </Link>
          <button type="button" className="btn btn-small" onClick={props.onArchive}>
            {ko.projects.archive}
          </button>
        </>
      ) : null}
      {!p.isSystem && p.status === 'archived' ? (
        <button type="button" className="btn btn-small" onClick={() => void unarchive()}>
          {ko.projects.unarchive}
        </button>
      ) : null}
      {!p.isSystem ? (
        <button type="button" className="btn btn-small btn-danger" onClick={props.onDelete}>
          {ko.projects.delete}
        </button>
      ) : null}
    </div>
  );
}

export function ProjectsPage(): ReactNode {
  const { client } = useSession();
  const now = useNow();
  const [text, setText] = useState('');
  const [q, setQ] = useState('');
  const [includeArchived, setIncludeArchived] = useState(false);
  const [archiving, setArchiving] = useState<ProjectFull | null>(null);
  const [deleting, setDeleting] = useState<ProjectFull | null>(null);

  useEffect(() => {
    const t = setTimeout(() => setQ(text.trim()), 300);
    return () => clearTimeout(t);
  }, [text]);

  const list = useQuery({
    queryKey: [...qk.projects, 'full', q, includeArchived],
    queryFn: () =>
      client.get<{ items: ProjectFull[] }>('/projects', {
        q: q || undefined,
        includeArchived: includeArchived ? true : undefined,
      }),
  });
  const items = list.data?.items ?? [];

  return (
    <section>
      <div className="page-head">
        <h1>{ko.projects.title}</h1>
        <span className="spacer" />
        <Link className="btn" to="/projects/import">
          {ko.projects.import}
        </Link>
        <Link className="btn btn-primary" to="/projects/new">
          {ko.projects.create}
        </Link>
      </div>
      <div className="filter-bar">
        <div className="filter-search">
          <input
            type="search"
            aria-label={ko.projects.search}
            placeholder={ko.projects.search}
            value={text}
            onChange={(e) => setText(e.target.value)}
          />
        </div>
        <label className="check">
          <input
            type="checkbox"
            checked={includeArchived}
            onChange={(e) => setIncludeArchived(e.target.checked)}
          />{' '}
          {ko.projects.includeArchived}
        </label>
      </div>

      {list.isLoading ? <Skeleton lines={4} onRetry={() => void list.refetch()} /> : null}
      {list.isError ? (
        <ErrorState
          error={list.error}
          onRetry={() => void list.refetch()}
          stale={items.length > 0}
        />
      ) : null}
      {!list.isLoading && !list.isError && items.length === 0 ? (
        <EmptyState
          message={ko.projects.empty}
          filtered={q !== ''}
          onResetFilter={() => setText('')}
        />
      ) : null}

      {items.length > 0 ? (
        <table className="ticket-table project-table">
          <thead>
            <tr>
              <th scope="col">{ko.projects.columns.name}</th>
              <th scope="col">{ko.projects.columns.status}</th>
              <th scope="col">{ko.projects.columns.stack}</th>
              <th scope="col">{ko.projects.columns.folder}</th>
              <th scope="col">{ko.projects.columns.github}</th>
              <th scope="col">{ko.projects.columns.open}</th>
              <th scope="col">{ko.projects.columns.waiting}</th>
              <th scope="col">{ko.projects.columns.last}</th>
              <th scope="col">
                <span className="sr-only">{ko.projects.actionsLabel}</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {items.map((p) => (
              <tr key={p.id}>
                <td data-label={ko.projects.columns.name}>
                  <Link to={`/p/${encodeURIComponent(p.slug)}`}>{p.name}</Link>{' '}
                  {p.isSystem ? <SystemProjectBadge /> : null}
                </td>
                <td data-label={ko.projects.columns.status}>
                  <span className="badge badge-outline">
                    {ko.projects.status[p.status] ?? p.status}
                  </span>
                </td>
                <td data-label={ko.projects.columns.stack}>
                  {ko.projects.stack[p.stack] ?? p.stack}
                </td>
                <td data-label={ko.projects.columns.folder} className="path-cell">
                  {p.folderPath}
                </td>
                <td data-label={ko.projects.columns.github}>{githubText(p)}</td>
                <td data-label={ko.projects.columns.open}>{p.openTicketCount}</td>
                <td data-label={ko.projects.columns.waiting}>{p.waitingCount}</td>
                <td data-label={ko.projects.columns.last}>
                  {p.lastActivityAt ? <TimeText at={p.lastActivityAt} now={now} /> : '-'}
                </td>
                <td>
                  <RowActions
                    project={p}
                    onArchive={() => setArchiving(p)}
                    onDelete={() => setDeleting(p)}
                  />
                  {p.isSystem && p.status === 'setup' ? (
                    <p role="alert" className="field-error">
                      {ko.projects.systemSetup}
                    </p>
                  ) : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}

      {archiving ? <ArchiveDialog project={archiving} onClose={() => setArchiving(null)} /> : null}
      {deleting ? <DeleteDialog project={deleting} onClose={() => setDeleting(null)} /> : null}
    </section>
  );
}
