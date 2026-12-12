import { and, isNotNull, lt, or, sql } from 'drizzle-orm';
import { RETENTION_MS } from '@devserver/shared';
import {
  authSessions,
  cleanupRuns,
  events,
  idempotencyKeys,
  incidents,
  notifications,
} from '../schema/index.js';
import type { RepoDeps } from './deps.js';

// 07 6절 보관 정책의 DB 정리 함수. 서버가 하루 1회와 기동 시 실행하고, 건수를 감사 로그에 남긴다(호출 쪽 책임).
// 첨부(30일)·프로젝트 물리 삭제·휴지통은 파일 삭제가 따르므로 각 도메인 함수(`listExpiredAttachments` 등)가 맡는다.

export interface RetentionResult {
  notifications: number;
  events: number;
  incidents: number;
  cleanupRuns: number;
  idempotencyKeys: number;
  authSessions: number;
}

/** 알림 90일(발송 기록은 CASCADE)·이벤트 24시간·incidents 90일·정리 회차 365일·멱등 키 24시간·세션 7일. */
export function purgeExpired(deps: RepoDeps): RetentionResult {
  const now = deps.clock.now();
  return deps.db.transaction((tx) => ({
    notifications: tx
      .delete(notifications)
      .where(lt(notifications.createdAt, now - RETENTION_MS.notifications))
      .run().changes,
    events: tx
      .delete(events)
      .where(lt(events.createdAt, now - RETENTION_MS.events))
      .run().changes,
    incidents: tx
      .delete(incidents)
      .where(lt(incidents.occurredAt, now - RETENTION_MS.incidents))
      .run().changes,
    cleanupRuns: tx
      .delete(cleanupRuns)
      .where(
        and(
          isNotNull(cleanupRuns.endedAt),
          lt(cleanupRuns.endedAt, now - RETENTION_MS.cleanupRuns),
        ),
      )
      .run().changes,
    idempotencyKeys: tx
      .delete(idempotencyKeys)
      .where(lt(idempotencyKeys.createdAt, now - RETENTION_MS.idempotencyKeys))
      .run().changes,
    // 만료 또는 폐기 후 7일이 지난 세션
    authSessions: tx
      .delete(authSessions)
      .where(
        or(
          lt(authSessions.expiresAt, now - RETENTION_MS.authSessions),
          and(
            isNotNull(authSessions.revokedAt),
            sql`${authSessions.revokedAt} < ${now - RETENTION_MS.authSessions}`,
          ),
        ),
      )
      .run().changes,
  }));
}
