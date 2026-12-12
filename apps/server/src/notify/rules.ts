import type { NOTIFICATION_EVENTS } from '@devserver/shared';

export type NotificationEvent = (typeof NOTIFICATION_EVENTS)[number];

// 04 11.2절: 사건별 알림 채널 표. 앱 내 여부는 알림 행의 `inApp`이 정하고, 여기서는 푸시·Slack만 정한다.

export type Severity = 'critical' | 'high' | 'medium' | 'low';

export interface ChannelRule {
  webPush: boolean;
  slack: boolean;
}

const BOTH: ChannelRule = { webPush: true, slack: true };
const SLACK_ONLY: ChannelRule = { webPush: false, slack: true };
const NONE: ChannelRule = { webPush: false, slack: false };

/** 사건 → 푸시·Slack 여부. `severity`는 자가 장애 사건(`incident`·`apply_result`·장애 승인 요청)에만 쓴다. */
export function channelsFor(event: NotificationEvent, severity?: Severity): ChannelRule {
  switch (event) {
    case 'question':
    case 'action_required':
    case 'ticket_done':
    case 'limit_started':
    case 'limit_resumed':
    case 'reminder':
      return BOTH;
    case 'approval_request':
      // 자가 장애 반영 승인 요청: `low`는 푸시·Slack 모두 없다.
      return severity === 'low' ? NONE : BOTH;
    case 'incident':
      // `critical`·`high`·`medium`은 모두, `low`는 앱 내만
      return severity === 'low' ? NONE : BOTH;
    case 'apply_result':
      // 자동 반영·승인 반영 완료: 푸시는 `low` 제외, Slack은 항상
      return severity === 'low' ? SLACK_ONLY : BOTH;
    case 'stage_progress':
    case 'resource_paused':
    case 'resource_resumed':
    case 'cleanup_done':
      return SLACK_ONLY;
    case 'external_change':
      return NONE;
    default: {
      const never: never = event;
      void never;
      return NONE;
    }
  }
}

/** 사건 종류의 한국어 표시(푸시·Slack 본문) */
export const EVENT_LABELS: Record<NotificationEvent, string> = {
  question: '질문',
  approval_request: '승인 요청',
  action_required: '조치 필요',
  ticket_done: '완료',
  stage_progress: '진행',
  limit_started: '사용 한도 대기 시작',
  limit_resumed: '사용 한도 대기 종료',
  reminder: '24시간 넘게 응답 대기',
  external_change: '외부 변경 감지',
  resource_paused: '자원 일시정지',
  resource_resumed: '자원 재개',
  cleanup_done: '디스크 정리 완료',
  incident: '장애',
  apply_result: '반영 결과',
};

/** 웹에서 답해야 하는 사건: Slack 마지막 줄이 `답변은 웹에서: <링크>`다(04 6.1절). */
export const NEEDS_WEB_ANSWER: ReadonlySet<NotificationEvent> = new Set([
  'question',
  'approval_request',
  'action_required',
  'reminder',
]);
