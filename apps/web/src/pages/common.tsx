import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { useParams } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { personaLabel } from '@devserver/shared';
import type { Persona } from '@devserver/shared';
import { qk } from '../api/query-keys';
import type { ProjectSummary } from '../api/types';
import { useSession } from '../auth/session';
import { PersonaBadge, blockedByText } from '../components/badges';
import { formatRelative, formatDateTime } from '../lib/time';
import { ko } from '../messages/ko';
import type { TicketSummary } from '../api/types';

/** 30초마다 갱신되는 현재 시각(상대 시각 표시용). */
export function useNow(intervalMs = 30_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(t);
  }, [intervalMs]);
  return now;
}

export interface ProjectScope {
  /** `/p/:p/...` 경로의 slug. 전체 범위면 null */
  slug: string | null;
  project: ProjectSummary | null;
  projects: ProjectSummary[];
  loading: boolean;
  /** 경로에 프로젝트가 있는데 목록에서 찾지 못했다 */
  unknown: boolean;
}

export function useProjectScope(): ProjectScope {
  const { p } = useParams();
  const { client } = useSession();
  const q = useQuery({
    queryKey: qk.projects,
    queryFn: () => client.get<{ items: ProjectSummary[] }>('/projects'),
  });
  const projects = q.data?.items ?? [];
  const slug = p ?? null;
  const project = slug ? (projects.find((x) => x.slug === slug) ?? null) : null;
  return {
    slug,
    project,
    projects,
    loading: q.isLoading,
    unknown: slug !== null && !q.isLoading && project === null,
  };
}

export function TimeText(props: { at: number; now: number }): ReactNode {
  return (
    <time dateTime={new Date(props.at).toISOString()} title={formatDateTime(props.at)}>
      {formatRelative(props.at, props.now)}
    </time>
  );
}

/** 카드·행에 보이는 담당 역할: 실행 중이면 activePersona, 아니면 subtask의 persona. */
export function shownPersona(
  t: Pick<TicketSummary, 'activePersona' | 'persona' | 'type'>,
): Persona | null {
  if (t.activePersona) return t.activePersona;
  return t.type === 'subtask' ? t.persona : null;
}

export function PersonaOf(props: { ticket: TicketSummary }): ReactNode {
  const p = shownPersona(props.ticket);
  return p ? <PersonaBadge name={personaLabel(p)} /> : null;
}

export function BlockedLine(props: { blockedBy: TicketSummary['blockedBy'] }): ReactNode {
  const text = blockedByText(props.blockedBy);
  return text ? <span className="muted blocked-line">{text}</span> : null;
}

export function waitLabel(t: Pick<TicketSummary, 'waitingFor'>): string {
  return ko.tickets.waitingFor[t.waitingFor] ?? ko.tickets.none;
}

/** 폭 767px 이하인가(모바일 칸반은 드래그를 끈다). `matchMedia`가 없으면 false. */
export function useIsNarrow(): boolean {
  const query = '(max-width: 767px)';
  const [narrow, setNarrow] = useState(() => globalThis.matchMedia?.(query).matches ?? false);
  useEffect(() => {
    const mq = globalThis.matchMedia?.(query);
    if (!mq) return;
    const on = (): void => setNarrow(mq.matches);
    mq.addEventListener?.('change', on);
    return () => mq.removeEventListener?.('change', on);
  }, []);
  return narrow;
}
