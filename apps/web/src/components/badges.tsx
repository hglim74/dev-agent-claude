import type { ReactNode } from 'react';
import { STATUS_LABELS, TICKET_TYPE_LABELS } from '@devserver/shared';
import type { TicketStatus, TicketType } from '@devserver/shared';
import { ko } from '../messages/ko';

// 13 8.2·8.3절: 아이콘 + 한국어 글자. 색만으로 구분하지 않는다.

export interface BadgeInput {
  status: string;
  waitingFor?: string;
  holdReason?: string | null;
  resolution?: string | null;
  running?: boolean;
  blockedBy?: string | null;
  queueState?: string | null;
  childWaiting?: boolean;
  /** `building`·`testing` 등은 "AI 실행 중" 대신 "실행 중" */
  aiJob?: boolean;
}

export interface PrimaryBadge {
  key: string;
  icon: string;
  label: string;
  tone: 'ok' | 'muted' | 'answer' | 'approval' | 'danger' | 'warn' | 'info' | 'running';
  blinking?: boolean;
}

const FAILURE_HOLDS = ['failed', 'interrupted', 'limit_exhausted', 'push_failed'];
const MACHINE_STATUSES = ['building', 'testing', 'merging', 'deploying', 'versioning'];

/** 8.2절 표의 위쪽 1개를 주 배지로 고른다. */
export function primaryBadge(t: BadgeInput): PrimaryBadge | null {
  if (t.status === 'done') return { key: 'done', icon: '✓', label: ko.badge.done, tone: 'ok' };
  if (t.status === 'canceled')
    return { key: 'canceled', icon: '✕', label: ko.badge.canceled, tone: 'muted' };
  const w = t.waitingFor ?? 'none';
  if (w === 'answer')
    return { key: 'answer', icon: '❓', label: ko.badge.waitingAnswer, tone: 'answer' };
  if (w === 'approval')
    return { key: 'approval', icon: '✋', label: ko.badge.waitingApproval, tone: 'approval' };
  if (w === 'action') {
    if (t.holdReason && FAILURE_HOLDS.includes(t.holdReason))
      return { key: 'failed', icon: '⚠', label: ko.badge.failed, tone: 'danger' };
    const paused = t.holdReason === 'paused' || t.holdReason === 'question_paused';
    return {
      key: 'action',
      icon: '⏸',
      label: paused ? ko.badge.paused : ko.badge.action,
      tone: 'warn',
    };
  }
  if (w === 'limit') return { key: 'limit', icon: '⏳', label: ko.badge.limit, tone: 'info' };
  if (w === 'resource')
    return { key: 'resource', icon: '⏸', label: ko.badge.resource, tone: 'info' };
  if (t.running) {
    const machine = MACHINE_STATUSES.includes(t.status);
    return {
      key: 'running',
      icon: '●',
      label: machine || t.aiJob === false ? ko.badge.running : ko.badge.aiRunning,
      tone: 'running',
      blinking: true,
    };
  }
  if (t.blockedBy || t.queueState === 'queued')
    return { key: 'queued', icon: '○', label: ko.badge.queued, tone: 'muted' };
  return null;
}

export function blockedByText(
  blockedBy: string | null | undefined,
  detail?: string | null,
): string | null {
  if (!blockedBy) return null;
  if (detail) return detail;
  const map = ko.blockedBy as Record<string, string>;
  return map[blockedBy] ?? null;
}

export function StatusBadge(props: { ticket: BadgeInput }): ReactNode {
  const status = props.ticket.status as TicketStatus;
  const name = STATUS_LABELS[status] ?? props.ticket.status;
  const p = primaryBadge(props.ticket);
  return (
    <span className="badge-group">
      <span className="badge badge-status">{name}</span>
      {p ? (
        <span className={`badge badge-${p.tone}${p.blinking ? ' badge-blink' : ''}`}>
          <span aria-hidden="true">{p.icon}</span> {p.label}
        </span>
      ) : null}
      {props.ticket.childWaiting ? (
        <span className="badge badge-outline">
          <span aria-hidden="true">❓</span> {ko.badge.childWaiting}
        </span>
      ) : null}
    </span>
  );
}

export function WaitBadge(props: { kind: 'answer' | 'approval'; elapsed?: string }): ReactNode {
  const isAnswer = props.kind === 'answer';
  return (
    <span className={`badge ${isAnswer ? 'badge-answer' : 'badge-approval'}`}>
      <span aria-hidden="true">{isAnswer ? '❓' : '✋'}</span>{' '}
      {isAnswer ? ko.badge.waitingAnswer : ko.badge.waitingApproval}
      {props.elapsed ? ` · ${props.elapsed}` : ''}
    </span>
  );
}

const PRIORITY_ICON = { urgent: '‼', high: '▲', medium: '■', low: '▽' } as const;
export function PriorityIcon(props: { priority: keyof typeof PRIORITY_ICON }): ReactNode {
  return (
    <span className={`badge badge-prio-${props.priority}`}>
      <span aria-hidden="true">{PRIORITY_ICON[props.priority]}</span> {ko.priority[props.priority]}
    </span>
  );
}

const TYPE_ICON: Record<TicketType, string> = {
  new_dev: '✦',
  issue: '🐞',
  enhancement: '＋',
  release: '🚀',
  subtask: '↳',
  setup: '⚙',
};
export function TypeIcon(props: { type: TicketType }): ReactNode {
  return (
    <span className="badge badge-outline">
      <span aria-hidden="true">{TYPE_ICON[props.type]}</span> {TICKET_TYPE_LABELS[props.type]}
    </span>
  );
}

const GRADE_ICON = { critical: '‼', high: '▲', medium: '■', low: '▽' } as const;
export function GradeBadge(props: { grade: keyof typeof GRADE_ICON }): ReactNode {
  return (
    <span className={`badge badge-grade-${props.grade}`}>
      <span aria-hidden="true">{GRADE_ICON[props.grade]}</span> {ko.grade[props.grade]}
    </span>
  );
}

const APPLY_STYLE: Record<keyof typeof ko.applyState, { icon: string; tone: string }> = {
  evaluating: { icon: '…', tone: 'muted' },
  approval_waiting: { icon: '✋', tone: 'approval' },
  queued: { icon: '○', tone: 'muted' },
  applying: { icon: '●', tone: 'running' },
  applied: { icon: '✓', tone: 'ok' },
  rolled_back: { icon: '↩', tone: 'danger' },
  failed: { icon: '⚠', tone: 'danger' },
  rejected: { icon: '✕', tone: 'muted' },
  superseded: { icon: '≈', tone: 'muted' },
};
export function ApplyStateBadge(props: { state: keyof typeof ko.applyState }): ReactNode {
  const s = APPLY_STYLE[props.state];
  return (
    <span className={`badge badge-${s.tone}`}>
      <span aria-hidden="true">{s.icon}</span> {ko.applyState[props.state]}
    </span>
  );
}

export function PersonaBadge(props: { name: string }): ReactNode {
  return <span className="badge badge-neutral">{props.name}</span>;
}

export function SystemProjectBadge(): ReactNode {
  return <span className="badge badge-outline">{ko.badge.systemProject}</span>;
}
