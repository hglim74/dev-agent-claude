import { useState } from 'react';
import type { ReactNode } from 'react';
import {
  GRADES,
  APPLY_STATES,
  ORIGINS,
  PERSONA_IDS,
  PRIORITIES,
  REQUEST_TICKET_TYPES,
  TICKET_STATUSES,
  STATUS_LABELS,
  TICKET_TYPE_LABELS,
  WAITING_FOR_VALUES,
  personaLabel,
} from '@devserver/shared';
import { Dialog } from '../components/Dialog';
import { ko } from '../messages/ko';
import type { ProjectSummary } from '../api/types';
import { activeFilterCount, resetFilters, setSingle, toggleMulti } from './ticket-query';
import type { MultiKey } from './ticket-query';

// 13 5.5절: 칸반·리스트가 같은 조건(질의 문자열)을 공유한다. 필터는 "적용"을 눌러 반영한다.

interface Group {
  key: MultiKey;
  label: string;
  options: { value: string; label: string }[];
}

const GROUPS: Group[] = [
  {
    key: 'type',
    label: ko.tickets.filters.type,
    options: REQUEST_TICKET_TYPES.map((v) => ({ value: v, label: TICKET_TYPE_LABELS[v] })),
  },
  {
    key: 'status',
    label: ko.tickets.filters.status,
    options: TICKET_STATUSES.map((v) => ({ value: v, label: STATUS_LABELS[v] })),
  },
  {
    key: 'priority',
    label: ko.tickets.filters.priority,
    options: PRIORITIES.map((v) => ({ value: v, label: ko.priority[v] })),
  },
  {
    key: 'waitingFor',
    label: ko.tickets.filters.waitingFor,
    options: WAITING_FOR_VALUES.filter((v) => v !== 'none').map((v) => ({
      value: v,
      label: ko.tickets.waitingFor[v] ?? v,
    })),
  },
  {
    key: 'persona',
    label: ko.tickets.filters.persona,
    options: PERSONA_IDS.map((v) => ({ value: v, label: personaLabel(v) })),
  },
  {
    key: 'origin',
    label: ko.tickets.filters.origin,
    options: ORIGINS.map((v) => ({ value: v, label: ko.tickets.origin[v] ?? v })),
  },
  {
    key: 'grade',
    label: ko.tickets.filters.grade,
    options: GRADES.map((v) => ({ value: v, label: ko.grade[v] })),
  },
  {
    key: 'applyState',
    label: ko.tickets.filters.applyState,
    options: APPLY_STATES.map((v) => ({ value: v, label: ko.applyState[v] })),
  },
];

function FilterDialog(props: {
  params: URLSearchParams;
  scoped: boolean;
  projects: ProjectSummary[];
  onApply: (p: URLSearchParams) => void;
  onClose: () => void;
}): ReactNode {
  const [draft, setDraft] = useState(() => new URLSearchParams(props.params));
  const labels = draft.getAll('label').join(', ');
  return (
    <Dialog
      title={ko.tickets.filter}
      onClose={props.onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={() => setDraft(resetFilters(draft))}>
            {ko.tickets.reset}
          </button>
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => {
              props.onApply(draft);
              props.onClose();
            }}
          >
            {ko.tickets.apply}
          </button>
        </>
      }
    >
      {!props.scoped ? (
        <label className="field">
          <span>{ko.tickets.filters.project}</span>
          <select
            value={draft.get('projectId') ?? ''}
            onChange={(e) => setDraft(setSingle(draft, 'projectId', e.target.value || null))}
          >
            <option value="">{ko.tickets.filters.all}</option>
            {props.projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </label>
      ) : null}
      {GROUPS.map((g) => (
        <fieldset key={g.key} className="filter-group">
          <legend>{g.label}</legend>
          {g.options.map((o) => (
            <label key={o.value} className="check">
              <input
                type="checkbox"
                checked={draft.getAll(g.key).includes(o.value)}
                onChange={() => setDraft(toggleMulti(draft, g.key, o.value))}
              />{' '}
              {o.label}
            </label>
          ))}
        </fieldset>
      ))}
      <label className="field">
        <span>{ko.tickets.filters.label}</span>
        <input
          type="text"
          value={labels}
          onChange={(e) => {
            const next = new URLSearchParams(draft);
            next.delete('label');
            for (const l of e.target.value
              .split(',')
              .map((x) => x.trim())
              .filter(Boolean))
              next.append('label', l);
            setDraft(next);
          }}
        />
      </label>
    </Dialog>
  );
}

export function FilterBar(props: {
  params: URLSearchParams;
  setParams: (p: URLSearchParams) => void;
  scoped: boolean;
  projects: ProjectSummary[];
  /** 정렬은 리스트에서만 */
  showSort?: boolean;
}): ReactNode {
  const { params, setParams } = props;
  const [open, setOpen] = useState(false);
  const [text, setText] = useState(params.get('q') ?? '');
  const n = activeFilterCount(params);
  const sort = params.get('sort') ?? 'updated';
  const order = params.get('order') ?? 'desc';

  return (
    <div className="filter-bar">
      <form
        role="search"
        className="filter-search"
        onSubmit={(e) => {
          e.preventDefault();
          setParams(setSingle(params, 'q', text.trim() || null));
        }}
      >
        <label className="sr-only" htmlFor="ticket-search">
          {ko.tickets.searchLabel}
        </label>
        <input
          id="ticket-search"
          type="search"
          value={text}
          placeholder={ko.tickets.searchHint}
          onChange={(e) => setText(e.target.value)}
        />
        <button type="submit" className="btn">
          {ko.tickets.search}
        </button>
      </form>
      <div className="filter-quick" role="group" aria-label={ko.tickets.filter}>
        {Object.entries(ko.tickets.quick).map(([k, label]) => (
          <button
            key={k}
            type="button"
            className="btn btn-small"
            aria-pressed={params.get('quick') === k}
            onClick={() =>
              setParams(setSingle(params, 'quick', params.get('quick') === k ? null : k))
            }
          >
            {label}
          </button>
        ))}
        <label className="check">
          <input
            type="checkbox"
            checked={params.get('includeSubtasks') === 'true'}
            onChange={(e) =>
              setParams(setSingle(params, 'includeSubtasks', e.target.checked ? 'true' : null))
            }
          />{' '}
          {ko.tickets.includeSubtasks}
        </label>
        <label className="check">
          <input
            type="checkbox"
            checked={params.get('includeSetup') === 'true'}
            onChange={(e) =>
              setParams(setSingle(params, 'includeSetup', e.target.checked ? 'true' : null))
            }
          />{' '}
          {ko.tickets.includeSetup}
        </label>
      </div>
      <button type="button" className="btn" onClick={() => setOpen(true)}>
        {n > 0 ? ko.tickets.filterCount(n) : ko.tickets.filter}
      </button>
      {props.showSort ? (
        <span className="filter-sort">
          <label>
            <span className="sr-only">{ko.tickets.sort}</span>
            <select
              aria-label={ko.tickets.sort}
              value={sort}
              onChange={(e) =>
                setParams(
                  setSingle(params, 'sort', e.target.value === 'updated' ? null : e.target.value),
                )
              }
            >
              {Object.entries(ko.tickets.sorts).map(([k, label]) => (
                <option key={k} value={k}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          <button
            type="button"
            className="btn btn-small"
            aria-label={order === 'desc' ? ko.tickets.order.desc : ko.tickets.order.asc}
            onClick={() => setParams(setSingle(params, 'order', order === 'desc' ? 'asc' : null))}
          >
            {order === 'desc' ? '↓' : '↑'}
          </button>
        </span>
      ) : null}
      {open ? (
        <FilterDialog
          params={params}
          scoped={props.scoped}
          projects={props.projects}
          onApply={(p) => {
            // 적용 때 검색어·정렬은 현재 값을 유지한다.
            const next = new URLSearchParams(p);
            for (const k of ['q', 'quick', 'sort', 'order', 'includeSubtasks', 'includeSetup']) {
              const v = params.get(k);
              if (v) next.set(k, v);
              else next.delete(k);
            }
            setParams(next);
          }}
          onClose={() => setOpen(false)}
        />
      ) : null}
    </div>
  );
}
