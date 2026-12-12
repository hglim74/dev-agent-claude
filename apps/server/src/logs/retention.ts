import fs from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';
import { and, eq, inArray, isNotNull, lt } from 'drizzle-orm';
import { TERMINAL_STATUSES } from '@devserver/shared';
import type { Clock, TimerHandle } from '../adapters/host/clock.js';
import { appendAudit, getSetting, type RepoDeps } from '../db/repos/index.js';
import { commandRuns, jobs, runs, tickets } from '../db/schema/index.js';
import type { ModuleLogger } from '../logging/index.js';
import { dirSize, resolveInsideData } from './files.js';
import { LOG_SOURCES, utcDay } from './server-logs.js';

// 14 3.1·3.2절: 로그 로테이션 뒷정리(다음 날 gzip·종료 7일 뒤 run 로그 gzip)·보존 기간 삭제·합계 한도.
// 디스크 여유 공간(`D`)이 부족할 때의 정리는 `cleanup/`(20절), 배정 중단(`disk_blocked`)은 `resources/`(19절)가 맡는다.

const DAY = 86_400_000;
const GB = 1_000_000_000;
export const RUN_GZIP_AFTER_MS = 7 * DAY;
export const SERVER_LOG_FLOOR_DAYS = 7;
/** 배포 로그(LOG-6 `deploy_build`·`deploy`)는 365일 */
export const DEPLOY_RETENTION_DAYS = 365;
const DEPLOY_KINDS = ['deploy_build', 'deploy'] as const;
const GZIP_EXT = new Set(['.log', '.jsonl', '.md']);
const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;

export interface LogUsage {
  bytes: number;
  maxBytes: number;
  /** 한도의 80% 초과 */
  warn: boolean;
  checkedAt: number;
}

export interface MaintenanceResult {
  gzipped: number;
  expiredRemoved: number;
  overLimitRemoved: number;
  usage: LogUsage;
}

export interface LogMaintenanceOptions {
  repo: RepoDeps;
  dataRoot: string;
  clock: Clock;
  log: ModuleLogger;
}

function num(repo: RepoDeps, key: string, dflt: number): number {
  const v = getSetting(repo, { scope: 'global' }, key);
  return typeof v === 'number' && Number.isFinite(v) ? v : dflt;
}

async function gzipFile(file: string): Promise<boolean> {
  try {
    const st = await fs.stat(file);
    if (!st.isFile()) return false;
    const data = await fs.readFile(file);
    const out = `${file}.gz`;
    await fs.writeFile(out, zlib.gzipSync(data), { mode: 0o600 });
    await fs.rm(file, { force: true });
    return true;
  } catch {
    return false;
  }
}

async function removePath(p: string): Promise<number> {
  const st = await fs.stat(p).catch(() => null);
  if (!st) return -1;
  const bytes = st.isDirectory() ? (await dirSize(p)).bytes : st.size;
  await fs.rm(p, { recursive: true, force: true });
  return bytes;
}

export class LogMaintenance {
  private timer: TimerHandle | null = null;
  private stopped = true;
  private running: Promise<MaintenanceResult> | null = null;
  private last: LogUsage | null = null;

  constructor(private readonly o: LogMaintenanceOptions) {}

  get usage(): LogUsage | null {
    return this.last;
  }

  /** 기동 때 1회, 이후 하루 1회 */
  start(): void {
    this.stopped = false;
    const tick = (): void => {
      void this.runOnce()
        .catch((err) => this.o.log.warn('logs.maintenance_failed', '로그 정리 실패', { err }))
        .finally(() => {
          if (!this.stopped) this.timer = this.o.clock.setTimer(tick, CHECK_INTERVAL_MS);
        });
    };
    tick();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.timer?.cancel();
    this.timer = null;
    await this.running?.catch(() => undefined);
  }

  /** 동시에 두 번 돌지 않는다. */
  runOnce(): Promise<MaintenanceResult> {
    this.running ??= this.doRun().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  private async doRun(): Promise<MaintenanceResult> {
    const { repo, dataRoot, clock, log } = this.o;
    const now = clock.now();
    const serverDir = path.join(dataRoot, 'logs', 'server');
    const serverDays = num(repo, 'logs.serverRetentionDays', 30);
    const runDays = num(repo, 'logs.runRetentionDays', 90);
    const maxBytes = num(repo, 'logs.maxTotalGb', 10) * GB;
    let gzipped = 0;
    let expiredRemoved = 0;

    // ① 서버·접근·프론트 오류 로그: 날짜가 지난 파일 gzip, 보존 기간이 지난 파일 삭제(날짜 경계 UTC)
    const today = utcDay(now);
    const cutoffDay = utcDay(now - serverDays * DAY);
    for (const n of await fs.readdir(serverDir).catch(() => [] as string[])) {
      const m = new RegExp(
        `^(?:${LOG_SOURCES.join('|')})-(\\d{8})(?:-\\d+)?\\.jsonl(\\.gz)?$`,
      ).exec(n);
      if (!m) continue;
      const file = path.join(serverDir, n);
      if (m[1]! < cutoffDay) {
        if ((await removePath(file)) >= 0) expiredRemoved++;
      } else if (!m[2] && m[1]! < today && (await gzipFile(file))) {
        gzipped++;
      }
    }

    // ② run·명령 로그: 종료 7일 뒤 gzip, 보존 기간(배포는 365일) 뒤 삭제(미종료 티켓의 로그는 지우지 않음)
    const runRows = repo.db
      .select({ logDir: runs.logDir, endedAt: runs.endedAt, ticketId: runs.ticketId })
      .from(runs)
      .where(isNotNull(runs.endedAt))
      .all();
    const doneIds = new Set(
      repo.db
        .select({ id: tickets.id })
        .from(tickets)
        .where(inArray(tickets.status, [...TERMINAL_STATUSES]))
        .all()
        .map((r) => r.id),
    );
    for (const r of runRows) {
      const dir = resolveInsideData(dataRoot, r.logDir);
      if (!dir || r.endedAt === null) continue;
      if (doneIds.has(r.ticketId) && now - r.endedAt >= runDays * DAY) {
        if ((await removePath(dir)) >= 0) expiredRemoved++;
      } else if (now - r.endedAt >= RUN_GZIP_AFTER_MS) {
        gzipped += await this.gzipTree(dir);
      }
    }
    const cmdRows = repo.db
      .select({
        logPath: commandRuns.logPath,
        endedAt: commandRuns.endedAt,
        kind: commandRuns.kind,
        ticketId: jobs.ticketId,
      })
      .from(commandRuns)
      .innerJoin(jobs, eq(jobs.id, commandRuns.jobId))
      .where(and(isNotNull(commandRuns.endedAt)))
      .all();
    for (const c of cmdRows) {
      const file = resolveInsideData(dataRoot, c.logPath);
      if (!file || c.endedAt === null) continue;
      const days = (DEPLOY_KINDS as readonly string[]).includes(c.kind)
        ? DEPLOY_RETENTION_DAYS
        : runDays;
      if (doneIds.has(c.ticketId) && now - c.endedAt >= days * DAY) {
        if ((await removePath(file)) >= 0) expiredRemoved++;
      } else if (now - c.endedAt >= RUN_GZIP_AFTER_MS && GZIP_EXT.has(path.extname(file))) {
        if (await gzipFile(file)) gzipped++;
      }
    }

    // ③ 합계 한도(14 3.2절)
    let usage = await this.measure(maxBytes);
    let overLimitRemoved = 0;
    if (usage.bytes > maxBytes) {
      overLimitRemoved = await this.shrinkTo(Math.floor(maxBytes * 0.8), doneIds);
      usage = await this.measure(maxBytes);
      appendAudit(repo, {
        actorType: 'system',
        action: 'logs.purged_over_limit',
        targetType: 'logs',
        after: { removed: overLimitRemoved, bytes: usage.bytes, maxBytes },
        result: 'success',
      });
      log.warn('logs.over_limit', '로그 합계가 한도를 넘어 오래된 로그를 지웠습니다.', {
        removed: overLimitRemoved,
        bytes: usage.bytes,
      });
    } else if (usage.warn) {
      log.warn('logs.near_limit', '로그 합계가 한도의 80%를 넘었습니다.', {
        bytes: usage.bytes,
        maxBytes,
      });
    }
    this.last = usage;
    return { gzipped, expiredRemoved, overLimitRemoved, usage };
  }

  private async gzipTree(dir: string): Promise<number> {
    let n = 0;
    for (const e of await fs.readdir(dir, { withFileTypes: true }).catch(() => [])) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) n += await this.gzipTree(p);
      else if (e.isFile() && GZIP_EXT.has(path.extname(e.name)) && (await gzipFile(p))) n++;
    }
    return n;
  }

  async measure(maxBytes?: number): Promise<LogUsage> {
    const max = maxBytes ?? num(this.o.repo, 'logs.maxTotalGb', 10) * GB;
    const bytes = (await dirSize(path.join(this.o.dataRoot, 'logs'))).bytes;
    return { bytes, maxBytes: max, warn: bytes > max * 0.8, checkedAt: this.o.clock.now() };
  }

  /** 종료된 티켓의 run·명령 로그를 오래된 것부터, 그다음 서버 로그를 최근 7일까지 지워 `target` 이하로 줄인다. */
  private async shrinkTo(target: number, doneIds: Set<string>): Promise<number> {
    const { repo, dataRoot, clock } = this.o;
    let total = (await dirSize(path.join(dataRoot, 'logs'))).bytes;
    let removed = 0;
    const cand: { at: number; p: string }[] = [];
    for (const r of repo.db
      .select({ logDir: runs.logDir, endedAt: runs.endedAt, ticketId: runs.ticketId })
      .from(runs)
      .where(and(isNotNull(runs.endedAt), lt(runs.endedAt, clock.now())))
      .all()) {
      const p = resolveInsideData(dataRoot, r.logDir);
      if (p && r.endedAt !== null && doneIds.has(r.ticketId)) cand.push({ at: r.endedAt, p });
    }
    for (const c of repo.db
      .select({
        logPath: commandRuns.logPath,
        endedAt: commandRuns.endedAt,
        ticketId: jobs.ticketId,
      })
      .from(commandRuns)
      .innerJoin(jobs, eq(jobs.id, commandRuns.jobId))
      .where(isNotNull(commandRuns.endedAt))
      .all()) {
      const p = resolveInsideData(dataRoot, c.logPath);
      if (p && c.endedAt !== null && doneIds.has(c.ticketId)) cand.push({ at: c.endedAt, p });
    }
    cand.sort((a, b) => a.at - b.at);
    for (const c of cand) {
      if (total <= target) return removed;
      const freed = await removePath(c.p);
      if (freed >= 0) {
        total -= freed;
        removed++;
      }
    }
    const serverDir = path.join(dataRoot, 'logs', 'server');
    const floorDay = utcDay(clock.now() - SERVER_LOG_FLOOR_DAYS * DAY);
    const names = (await fs.readdir(serverDir).catch(() => [] as string[]))
      .map((n) => ({ n, m: /-(\d{8})(?:-\d+)?\.jsonl(?:\.gz)?$/.exec(n) }))
      .filter((x): x is { n: string; m: RegExpExecArray } => x.m !== null && x.m[1]! < floorDay)
      .sort((a, b) => a.m[1]!.localeCompare(b.m[1]!));
    for (const x of names) {
      if (total <= target) break;
      const freed = await removePath(path.join(serverDir, x.n));
      if (freed >= 0) {
        total -= freed;
        removed++;
      }
    }
    return removed;
  }
}
