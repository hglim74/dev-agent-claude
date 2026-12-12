import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import {
  DndContext,
  MouseSensor,
  TouchSensor,
  useDraggable,
  useDroppable,
  useSensor,
  useSensors,
} from '@dnd-kit/core';
import type { DragEndEvent } from '@dnd-kit/core';
import { KANBAN_COLUMNS, isTerminalStatus } from '@devserver/shared';
import { qk } from '../api/query-keys';
import type { BoardColumn, TicketSummary } from '../api/types';
import { useSession } from '../auth/session';
import {
  GradeBadge,
  PriorityIcon,
  StatusBadge,
  TypeIcon,
  ApplyStateBadge,
} from '../components/badges';
import { EmptyState, ErrorState, Skeleton } from '../components/states';
import { useToast } from '../components/Toast';
import { ko } from '../messages/ko';
import { BlockedLine, PersonaOf, useIsNarrow, useProjectScope } from './common';
import { CancelFlow } from './CancelFlow';
import { FilterBar } from './FilterBar';
import { ViewSwitch } from './ViewSwitch';
import { hasAnyCondition, queryKeyOf, resetFilters, storeView, toApiQuery } from './ticket-query';

// 13 5.4절·6.3절 칸반(S-04). 드래그는 "취소" 열로 놓는 것만 허용한다.

const PAGE = 50;
const LAST_COLUMN_KEY = 'devserver.kanbanColumn';

export function canCancelByDrag(t: Pick<TicketSummary, 'type' | 'status'>): boolean {
  return t.type !== 'setup' && !isTerminalStatus(t.status);
}

function Card(props: {
  t: TicketSummary;
  dragEnabled: boolean;
  onCancel: (t: TicketSummary) => void;
}): ReactNode {
  const { t } = props;
  const draggable = props.dragEnabled && canCancelByDrag(t);
  const drag = useDraggable({ id: t.key, disabled: !draggable });
  const [menu, setMenu] = useState(false);
  const style = drag.transform
    ? { transform: `translate3d(${drag.transform.x}px, ${drag.transform.y}px, 0)` }
    : undefined;
  return (
    <li
      ref={drag.setNodeRef}
      style={style}
      className={`kanban-card${drag.isDragging ? ' dragging' : ''}`}
      data-ticket={t.key}
      {...(draggable ? drag.attributes : {})}
      {...(draggable ? drag.listeners : {})}
    >
      <div className="card-top">
        <Link to={`/t/${encodeURIComponent(t.key)}`} className="card-key">
          {t.key}
        </Link>
        <TypeIcon type={t.type} />
        <PriorityIcon priority={t.priority} />
        {t.type !== 'setup' ? (
          <span className="card-menu">
            <button
              type="button"
              className="icon-btn"
              aria-label={`${t.key} ${ko.tickets.cardMenu}`}
              aria-haspopup="menu"
              aria-expanded={menu}
              onClick={() => setMenu((v) => !v)}
              onPointerDown={(e) => e.stopPropagation()}
            >
              ⋮
            </button>
            {menu ? (
              <ul role="menu" className="menu-list">
                <li role="none">
                  <Link role="menuitem" to={`/t/${encodeURIComponent(t.key)}`}>
                    {ko.tickets.menuOpen}
                  </Link>
                </li>
                {!isTerminalStatus(t.status) ? (
                  <li role="none">
                    <button
                      type="button"
                      role="menuitem"
                      className="btn btn-link"
                      onClick={() => {
                        setMenu(false);
                        props.onCancel(t);
                      }}
                    >
                      {ko.tickets.menuCancel}
                    </button>
                  </li>
                ) : null}
              </ul>
            ) : null}
          </span>
        ) : null}
      </div>
      <Link to={`/t/${encodeURIComponent(t.key)}`} className="card-title">
        {t.title}
      </Link>
      <div className="card-meta">
        <StatusBadge ticket={t} />
        <BlockedLine blockedBy={t.blockedBy} />
        {t.progress ? (
          <span className="muted" aria-label={`${t.progress.done}/${t.progress.total}`}>
            {t.progress.done}/{t.progress.total}
          </span>
        ) : null}
        <PersonaOf ticket={t} />
        {t.grade ? <GradeBadge grade={t.grade} /> : null}
        {t.applyState ? <ApplyStateBadge state={t.applyState} /> : null}
      </div>
    </li>
  );
}

function Column(props: {
  col: BoardColumn;
  label: string;
  shown: number;
  dragEnabled: boolean;
  onMore: () => void;
  onCancel: (t: TicketSummary) => void;
  listPath: string;
}): ReactNode {
  const drop = useDroppable({ id: props.col.column });
  const items = props.col.items;
  const closed = props.col.column === 'done' || props.col.column === 'canceled';
  return (
    <section
      ref={drop.setNodeRef}
      className={`kanban-col${drop.isOver ? ' over' : ''}`}
      id={`col-${props.col.column}`}
      aria-label={props.label}
      data-column={props.col.column}
    >
      <h2 className="col-title">
        {props.label} <span className="muted">{items.length}</span>
      </h2>
      <ul className="col-cards">
        {items.slice(0, props.shown).map((t) => (
          <Card key={t.id} t={t} dragEnabled={props.dragEnabled} onCancel={props.onCancel} />
        ))}
      </ul>
      {items.length > props.shown ? (
        <button type="button" className="btn btn-small" onClick={props.onMore}>
          {ko.tickets.columnMore}
        </button>
      ) : null}
      {closed ? (
        <p className="muted col-foot">
          {ko.tickets.oldDays} ·{' '}
          <Link
            to={`${props.listPath}${props.listPath.includes('?') ? '&' : '?'}status=${props.col.column}`}
          >
            {ko.tickets.columnShowAll}
          </Link>
        </p>
      ) : null}
    </section>
  );
}

export function KanbanPage(): ReactNode {
  const { client } = useSession();
  const scope = useProjectScope();
  const toast = useToast();
  const [params, setParams] = useSearchParams();
  const narrow = useIsNarrow();
  const [shown, setShown] = useState<Record<string, number>>({});
  const [cancelTarget, setCancelTarget] = useState<TicketSummary | null>(null);
  const [active, setActive] = useState<string | null>(() => {
    try {
      return globalThis.localStorage?.getItem(LAST_COLUMN_KEY) ?? null;
    } catch {
      return null;
    }
  });
  const scroller = useRef<HTMLDivElement>(null);
  useEffect(() => storeView('board'), []);

  const query = toApiQuery(params, { projectId: scope.project?.id ?? null });
  const waitingScope = scope.slug !== null && scope.project === null;
  const q = useQuery({
    queryKey: qk.ticketBoard(queryKeyOf(query)),
    enabled: !waitingScope,
    queryFn: () => client.get<{ columns: BoardColumn[] }>('/tickets/board', query),
  });

  const sensors = useSensors(
    useSensor(MouseSensor, { activationConstraint: { distance: 8 } }),
    // 13 5.4절: 터치 드래그는 250ms 길게 눌러 시작해 스크롤과 구분한다.
    useSensor(TouchSensor, { activationConstraint: { delay: 250, tolerance: 8 } }),
  );

  const columns = q.data?.columns ?? [];
  const byId = new Map(columns.map((c) => [c.column, c]));

  const onDragEnd = (e: DragEndEvent): void => {
    const key = String(e.active.id);
    const over = e.over ? String(e.over.id) : null;
    if (!over) return;
    const ticket = columns.flatMap((c) => c.items).find((t) => t.key === key);
    if (!ticket) return;
    const from = KANBAN_COLUMNS.find((c) =>
      (c.statuses as readonly string[]).includes(ticket.status),
    )?.id;
    if (over === from) return;
    if (over === 'canceled' && canCancelByDrag(ticket)) setCancelTarget(ticket);
    else toast.success(ko.tickets.dropRejected);
  };

  const selectColumn = (id: string): void => {
    setActive(id);
    try {
      globalThis.localStorage?.setItem(LAST_COLUMN_KEY, id);
    } catch {
      /* 저장 불가 환경은 기억하지 않는다 */
    }
    document
      .getElementById(`col-${id}`)
      ?.scrollIntoView?.({ behavior: 'smooth', inline: 'start', block: 'nearest' });
  };

  // 처음 여는 열은 마지막으로 본 열, 없으면 카드가 있는 첫 열(6.3절 1항).
  const firstWithCards = columns.find((c) => c.items.length > 0)?.column ?? null;
  const currentTab = active ?? firstWithCards;
  useEffect(() => {
    if (!narrow || !q.data || active) return;
    if (firstWithCards)
      document
        .getElementById(`col-${firstWithCards}`)
        ?.scrollIntoView?.({ inline: 'start', block: 'nearest' });
  }, [narrow, q.data, active, firstWithCards]);

  const filtered = hasAnyCondition(params);
  const base = scope.slug ? `/p/${encodeURIComponent(scope.slug)}/tickets` : '/tickets';
  const listPath = `${base}?${params.toString()}`.replace(/\?$/, '');
  const hasAny = columns.some((c) => c.items.length > 0);

  return (
    <section className="page kanban-page">
      <div className="page-head">
        <h1>{ko.nav.tickets}</h1>
        <ViewSwitch current="board" slug={scope.slug} params={params} />
      </div>
      <FilterBar
        params={params}
        setParams={(p) => setParams(p, { replace: true })}
        scoped={scope.slug !== null}
        projects={scope.projects}
      />
      {scope.unknown ? (
        <EmptyState message={ko.states.notFoundItem} />
      ) : q.isLoading || scope.loading ? (
        <Skeleton lines={5} onRetry={() => void q.refetch()} />
      ) : q.isError && !q.data ? (
        <ErrorState error={q.error} onRetry={() => void q.refetch()} />
      ) : !hasAny ? (
        <EmptyState
          filtered={filtered}
          onResetFilter={() => setParams(resetFilters(params))}
          message={filtered ? undefined : ko.tickets.empty}
        />
      ) : (
        <>
          {q.isError ? <ErrorState error={q.error} stale onRetry={() => void q.refetch()} /> : null}
          <div className="kanban-tabs" role="tablist" aria-label={ko.tickets.columnTabs}>
            {KANBAN_COLUMNS.map((c) => {
              const col = byId.get(c.id);
              const waiting = col?.items.some(
                (t) => t.waitingFor === 'answer' || t.waitingFor === 'approval',
              );
              return (
                <button
                  key={c.id}
                  type="button"
                  role="tab"
                  aria-selected={currentTab === c.id}
                  className="kanban-tab"
                  onClick={() => selectColumn(c.id)}
                >
                  {c.label} {col?.items.length ?? 0}
                  {waiting ? <span className="dot" aria-label={ko.badge.waitingAnswer} /> : null}
                </button>
              );
            })}
          </div>
          <DndContext sensors={sensors} onDragEnd={onDragEnd}>
            <div className="kanban-board" ref={scroller}>
              {KANBAN_COLUMNS.map((c) => {
                const col = byId.get(c.id) ?? {
                  column: c.id,
                  statuses: [...c.statuses],
                  items: [],
                };
                return (
                  <Column
                    key={c.id}
                    col={col}
                    label={c.label}
                    shown={shown[c.id] ?? PAGE}
                    dragEnabled={!narrow}
                    onMore={() => setShown({ ...shown, [c.id]: (shown[c.id] ?? PAGE) + PAGE })}
                    onCancel={setCancelTarget}
                    listPath={listPath}
                  />
                );
              })}
            </div>
          </DndContext>
          <p className="muted only-mobile">{ko.tickets.boardHint}</p>
        </>
      )}
      {cancelTarget ? (
        <CancelFlow ticket={cancelTarget} onClose={() => setCancelTarget(null)} />
      ) : null}
    </section>
  );
}
