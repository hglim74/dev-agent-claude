import type { Clock, TimerHandle } from '../adapters/host/clock.js';
import {
  bumpLimitWaitCount,
  clearLimitEvent,
  createNotification,
  extendLimitEvent,
  getOpenLimitEvent,
  listJobsByState,
  openLimitEvent,
  resumeJob,
  type JobRow,
  type RepoDeps,
} from '../db/repos/index.js';
import type { ModuleLogger } from '../logging/index.js';
import type { JobResult } from './job-runner.js';
import type { LimitDetection } from './limit-detect.js';
import { computeResumeAt, type ResetKind } from './limit-reset.js';

// 08 8.3절(INH-21): 한도 대기와 재개. 상태는 DB(`limit_events`·`jobs`)에만 있고 이 클래스는 해제 시각의 타이머만 쥔다.
// 서버를 다시 시작하면 기동 복구(`recoverOnStartup`)가 지난 사건을 닫고, 아직 남은 사건은 `arm()`이 타이머를 다시 건다.

export const DEFAULT_MAX_LIMIT_WAITS = 24;

export interface LimitHandling {
  /** `jobs`에 반영할 결과(`waiting`+`limit`, 상한 초과면 `waiting`+`action`) */
  result: Extract<JobResult, { status: 'waiting' }>;
  /** `limit_wait_count > maxLimitWaits` (T-C-04) */
  exhausted: boolean;
  /** 이 작업의 대기 횟수(이번 포함) */
  waitCount: number;
  limitEventId: string;
  /** 이번 도달로 사건이 새로 열렸는가(알림·코멘트는 사건당 1회) */
  eventCreated: boolean;
  resumeAt: number;
  resetKind: ResetKind;
}

export interface LimitCoordinatorHooks {
  /** 해제 시각이 되어 사건을 닫은 뒤, `waiting`(`limit`) 작업마다. 없으면 작업을 바로 `queued`로 돌린다 */
  onLimitReleased?(job: JobRow): void;
  /** 사건이 닫혀 AI 배정을 다시 시도해야 할 때 */
  wake?(): void;
}

export interface LimitCoordinatorOptions {
  repo: RepoDeps;
  clock: Clock;
  log: ModuleLogger;
  /** 현재 유효한 `maxLimitWaits`(전역·프로젝트 계층 병합 값). 0이면 첫 도달에서 상한 초과 */
  maxLimitWaits?: (job: JobRow) => number;
  hooks?: LimitCoordinatorHooks;
}

export class LimitCoordinator {
  private readonly repo: RepoDeps;
  private readonly clock: Clock;
  private readonly log: ModuleLogger;
  private readonly maxWaits: (job: JobRow) => number;
  private readonly hooks: LimitCoordinatorHooks;
  private timer: TimerHandle | null = null;

  constructor(o: LimitCoordinatorOptions) {
    this.repo = o.repo;
    this.clock = o.clock;
    this.log = o.log;
    this.maxWaits = o.maxLimitWaits ?? (() => DEFAULT_MAX_LIMIT_WAITS);
    this.hooks = o.hooks ?? {};
  }

  /**
   * 실행기가 `limit_reached`로 판정한 run을 처리한다(8.3절 1~4). 호출자는 돌려받은 `result`를 `JobResult`로
   * 반환하고, 티켓 전이(T-C-03·04)·코멘트는 `LimitHandling`을 보고 바깥이 한다.
   */
  handle(job: JobRow, detection: Pick<LimitDetection, 'sourceText' | 'timeText'>): LimitHandling {
    const now = this.clock.now();
    const est = computeResumeAt(detection.timeText, now);
    const opened = openLimitEvent(this.repo, {
      resumeAt: est.resumeAt,
      sourceText: detection.sourceText,
    });
    const event = opened.created
      ? opened.event
      : (extendLimitEvent(this.repo, opened.event.id, est.resumeAt) ?? opened.event);
    const waitCount = bumpLimitWaitCount(this.repo, job.id);
    const exhausted = waitCount > this.maxWaits(job);
    if (opened.created) {
      createNotification(this.repo, {
        event: 'limit_started',
        projectId: job.projectId,
        ticketId: job.ticketId,
        title: `사용량 한도에 도달했습니다. ${formatKst(event.resumeAt)}에 자동 재개합니다.`,
        dedupeKey: `limit:${event.id}`,
      });
    }
    this.arm();
    this.log.info('limit.reached', '사용량 한도에 도달했습니다.', {
      jobId: job.id,
      resumeAt: event.resumeAt,
      kind: est.kind,
      waitCount,
      exhausted,
    });
    return {
      result: exhausted
        ? { status: 'waiting', reason: 'action', notBeforeAt: null }
        : { status: 'waiting', reason: 'limit', notBeforeAt: event.resumeAt },
      exhausted,
      waitCount,
      limitEventId: event.id,
      eventCreated: opened.created,
      resumeAt: event.resumeAt,
      resetKind: est.kind,
    };
  }

  /** 열린 사건이 있으면 해제 시각에 `release()`가 불리도록 타이머를 (다시) 건다. 서버 기동 때도 부른다. */
  arm(): void {
    this.timer?.cancel();
    this.timer = null;
    const open = getOpenLimitEvent(this.repo);
    if (!open) return;
    const delay = Math.max(0, open.resumeAt - this.clock.now());
    this.timer = this.clock.setTimer(() => {
      this.timer = null;
      this.release();
    }, delay);
  }

  /** 해제 시각이 지났으면 사건을 닫고 대기 작업을 재개한다(8.3절 6). 아직이면 타이머만 다시 건다. */
  release(): boolean {
    const open = getOpenLimitEvent(this.repo);
    if (!open) return false;
    if (open.resumeAt > this.clock.now()) {
      this.arm();
      return false;
    }
    clearLimitEvent(this.repo, open.id);
    for (const job of listJobsByState(this.repo, 'waiting')) {
      if (job.waitReason !== 'limit') continue;
      try {
        if (this.hooks.onLimitReleased) this.hooks.onLimitReleased(job);
        else resumeJob(this.repo, job.id);
      } catch (err) {
        this.log.error('limit.release_failed', '한도 해제 후처리 오류', { err, jobId: job.id });
      }
    }
    createNotification(this.repo, {
      event: 'limit_resumed',
      title: '사용량 한도가 풀려 작업을 다시 시작합니다.',
      dedupeKey: `limit_resumed:${open.id}`,
    });
    this.log.info('limit.released', '사용량 한도를 해제했습니다.', { limitEventId: open.id });
    this.hooks.wake?.();
    return true;
  }

  stop(): void {
    this.timer?.cancel();
    this.timer = null;
  }
}

/** 알림 문구용 `YYYY-MM-DD HH:mm(KST)` */
export function formatKst(ms: number): string {
  const f = new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Asia/Seoul',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
  return `${f.format(new Date(ms))}(KST)`;
}
