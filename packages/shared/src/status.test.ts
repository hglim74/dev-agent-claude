import { describe, expect, it } from 'vitest';
import {
  HOLD_REASONS,
  KANBAN_COLUMNS,
  STATUS_LABELS,
  TICKET_STATUSES,
  WAITING_FOR_VALUES,
  isConsistentWaiting,
  isKanbanDropAllowed,
  isTerminalStatus,
  kanbanColumnOf,
} from './status.js';
import {
  CURRENT_MILESTONE,
  TICKET_TYPES,
  TICKET_TYPE_SUPPORTED_SINCE,
  isTicketTypeSupported,
} from './ticket-types.js';
import {
  DEFAULT_PERSONA,
  PERSONA_IDS,
  PERSONAS,
  SUBTASK_PERSONAS,
  isSubtaskPersona,
  normalizeSubtaskPersona,
} from './personas.js';

describe('status', () => {
  it('값 개수가 07 3.12절과 같다', () => {
    expect(TICKET_STATUSES).toHaveLength(17);
    expect(WAITING_FOR_VALUES).toHaveLength(6);
    expect(HOLD_REASONS).toHaveLength(14);
  });

  it('모든 상태가 정확히 한 칸반 열에 속하고 표시 이름이 있다', () => {
    const all = KANBAN_COLUMNS.flatMap((c) => [...c.statuses]);
    expect([...all].sort()).toEqual([...TICKET_STATUSES].sort());
    for (const s of TICKET_STATUSES) {
      expect(STATUS_LABELS[s]).toBeTruthy();
      expect(kanbanColumnOf(s)).toBeTruthy();
    }
    expect(kanbanColumnOf('spec_approval')).toBe('approval');
    expect(kanbanColumnOf('testing')).toBe('develop');
  });

  it('칸반 드래그는 비종료 상태에서 취소 열로만 허용한다', () => {
    expect(isKanbanDropAllowed('implementing', 'canceled')).toBe(true);
    expect(isKanbanDropAllowed('implementing', 'done')).toBe(false);
    expect(isKanbanDropAllowed('done', 'canceled')).toBe(false);
    expect(isKanbanDropAllowed('canceled', 'canceled')).toBe(false);
    expect(isTerminalStatus('done')).toBe(true);
    expect(isTerminalStatus('open')).toBe(false);
  });

  it('holdReason은 waitingFor=action일 때만 갖는다', () => {
    expect(isConsistentWaiting('action', 'failed')).toBe(true);
    expect(isConsistentWaiting('action', null)).toBe(false);
    expect(isConsistentWaiting('resource', null)).toBe(true);
    expect(isConsistentWaiting('limit', 'paused')).toBe(false);
  });
});

describe('ticket-types', () => {
  it('유형마다 지원 시작 마일스톤이 있다', () => {
    for (const t of TICKET_TYPES) expect(TICKET_TYPE_SUPPORTED_SINCE[t]).toBeTruthy();
    expect(isTicketTypeSupported('issue', 'M1')).toBe(true);
    expect(isTicketTypeSupported('new_dev', 'M1')).toBe(false);
    expect(isTicketTypeSupported('release', 'M3')).toBe(false);
    expect(isTicketTypeSupported('release', 'M4')).toBe(true);
    expect(CURRENT_MILESTONE).toBe('M1');
  });
});

describe('personas', () => {
  it('12개 중 하위 티켓에 지정 가능한 것은 8개다', () => {
    expect(PERSONA_IDS).toHaveLength(12);
    expect(SUBTASK_PERSONAS).toHaveLength(8);
    expect(PERSONAS.impl_backend.label).toBe('구현 BE');
    expect(isSubtaskPersona('architect')).toBe(false);
  });

  it('틀린·없는 역할은 impl_general로 정규화한다', () => {
    expect(normalizeSubtaskPersona('devops')).toBe(DEFAULT_PERSONA);
    expect(normalizeSubtaskPersona(undefined)).toBe('impl_general');
    expect(normalizeSubtaskPersona('architect')).toBe('impl_general');
    expect(normalizeSubtaskPersona('impl_database')).toBe('impl_database');
  });
});
