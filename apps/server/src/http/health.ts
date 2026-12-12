import { monitorEventLoopDelay } from 'node:perf_hooks';
import type { Sqlite } from '../db/client.js';

// 14 5.1절: `/healthz`는 DB `SELECT 1` 성공 + 이벤트 루프 지연 1초 미만이면 `200 ok`, 아니면 `503`.
// 본문에는 상세를 담지 않는다(SEC-9). 실패 사유는 서버 로그에만 남긴다.

export const MAX_EVENT_LOOP_LAG_MS = 1000;

export interface HealthResult {
  ok: boolean;
  /** 서버 로그용 사유. 응답 본문에는 쓰지 않는다. */
  reason?: string;
}

export type HealthCheck = () => HealthResult;

/** 마지막 호출 이후 이벤트 루프의 최대 지연(ms)을 재는 측정기 */
export interface LagProbe {
  /** 마지막 호출 이후의 최대 지연(ms)을 돌려 주고 초기화한다. */
  takeMaxLagMs(): number;
  stop(): void;
}

export function createEventLoopLagProbe(resolutionMs = 20): LagProbe {
  const h = monitorEventLoopDelay({ resolution: resolutionMs });
  h.enable();
  return {
    takeMaxLagMs() {
      // 히스토그램 값은 resolution 만큼의 기본 지연을 포함하므로 뺀다.
      const max = Number.isNaN(h.max) ? 0 : h.max / 1e6;
      h.reset();
      return Math.max(0, max - resolutionMs);
    },
    stop: () => h.disable(),
  };
}

export function createHealthCheck(o: {
  sqlite: Sqlite;
  lag: Pick<LagProbe, 'takeMaxLagMs'>;
  maxLagMs?: number;
}): HealthCheck {
  const limit = o.maxLagMs ?? MAX_EVENT_LOOP_LAG_MS;
  return () => {
    try {
      const row = o.sqlite.prepare('SELECT 1 AS ok').get() as { ok: number } | undefined;
      if (row?.ok !== 1) return { ok: false, reason: 'db_unexpected_result' };
    } catch (e) {
      return { ok: false, reason: `db_error:${(e as Error).name}` };
    }
    const lag = o.lag.takeMaxLagMs();
    if (lag >= limit) return { ok: false, reason: `event_loop_lag:${Math.round(lag)}ms` };
    return { ok: true };
  };
}
