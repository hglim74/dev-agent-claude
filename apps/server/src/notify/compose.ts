import { EVENT_LABELS, NEEDS_WEB_ANSWER, type NotificationEvent } from './rules.js';
import type { PushPayload } from '../adapters/notify/types.js';

// 04 6.1절(Slack 메시지)·04 11.2절(푸시 본문)·13 7절(이동 경로).

export const SLACK_SUMMARY_MAX_CHARS = 500;
export const SLACK_SUMMARY_MAX_LINES = 3;

export interface ComposeContext {
  event: NotificationEvent;
  /** 알림 한 줄 요약(비밀값은 호출 전에 가린다) */
  summary: string;
  projectName: string | null;
  ticketKey: string | null;
  ticketTitle: string | null;
  /** 눌렀을 때 열 웹 경로(`/t/SHOP-12#comment-…`) */
  link: string;
  /** AI 작업의 진행 알림에 넣는 페르소나 표시 이름 */
  actor?: string | null;
  publicOrigin: string;
}

/** 알림이 가리키는 웹 경로(12 11.2절 `link`) */
export function linkFor(n: {
  event: NotificationEvent;
  ticketKey: string | null;
  commentId: string | null;
}): string {
  if (n.ticketKey) {
    return `/t/${encodeURIComponent(n.ticketKey)}${n.commentId ? `#comment-${n.commentId}` : ''}`;
  }
  switch (n.event) {
    case 'cleanup_done':
    case 'action_required':
      return '/system/cleanup';
    case 'resource_paused':
    case 'resource_resumed':
    case 'incident':
    case 'apply_result':
    case 'limit_started':
    case 'limit_resumed':
      return '/system';
    default:
      return '/notifications';
  }
}

/** 요약을 줄 수·글자 수 상한에 맞춘다. 상한을 넘으면 `…`로 끝낸다. */
export function clampSummary(text: string): string {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l !== '')
    .slice(0, SLACK_SUMMARY_MAX_LINES);
  let out = lines.join('\n');
  if (out.length > SLACK_SUMMARY_MAX_CHARS) {
    out = `${out.slice(0, SLACK_SUMMARY_MAX_CHARS - 1)}…`;
  }
  return out;
}

/** 선택지 목록·답글 문법·버튼은 넣지 않는다. 웹 링크는 정확히 1개다(04 6.1절). */
export function composeSlackText(c: ComposeContext): string {
  const url = `${c.publicOrigin.replace(/\/+$/, '')}${c.link}`;
  const label = EVENT_LABELS[c.event];
  const who = c.actor ? `(${c.actor})` : '';
  const head = c.ticketKey
    ? `[${c.projectName ?? ''}] ${c.ticketKey} ${c.ticketTitle ?? ''} — ${label}${who}`
    : `[${c.projectName ?? 'devserver'}] ${label}${who}`;
  const tail = NEEDS_WEB_ANSWER.has(c.event) ? `답변은 웹에서: ${url}` : url;
  return [head.replace(/\s+/g, ' ').trim(), clampSummary(c.summary), tail]
    .filter((l) => l !== '')
    .join('\n');
}

/** 잠금 화면에 보이므로 프로젝트명·티켓키·제목·사건 종류만 담는다. */
export function composePushPayload(c: ComposeContext & { ticketId: string | null }): PushPayload {
  const label = EVENT_LABELS[c.event];
  return {
    title: c.ticketKey ? `[${c.projectName ?? ''}] ${c.ticketKey}`.replace('[] ', '') : 'devserver',
    body: c.ticketTitle ? `${c.ticketTitle} — ${label}` : label,
    tag: c.ticketId ? `ticket:${c.ticketId}` : `system:${c.event}`,
    link: c.link,
  };
}
