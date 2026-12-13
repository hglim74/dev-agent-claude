import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Clock } from '../../adapters/host/clock.js';
import type { DiskProbe } from '../../adapters/host/disk-probe.js';
import type { ToolProbe, ToolStatus } from '../../adapters/host/tool-probe.js';
import {
  appendAudit,
  getOpenLimitEvent,
  getRunningSelfUpdate,
  getServerState,
  listQueuedJobs,
  listResourcePausedJobs,
  listRunningJobs,
  setServerState,
  type RepoDeps,
} from '../../db/repos/index.js';
import { readConcurrencyLimits } from '../../queue/limits.js';
import type { BackupService } from '../../backup/service.js';
import type { LogMaintenance } from '../../logs/retention.js';
import type { ResourceStatusProvider } from '../../resources/monitor.js';
import { ApiError, parseWith } from '../errors.js';
import { adminId, ipOf } from './helpers.js';

// 12 11.3절: `GET /system/status`, `POST /system/check`, `PUT /system/dispatch`.

export type HelperStatus = 'ok' | 'not_installed' | 'error';

export interface SystemRouteDeps {
  repo: RepoDeps;
  clock: Clock;
  clientIpHeader: string;
  dataRoot: string;
  /** 모든 파일시스템 중 가장 작은 여유(바이트). 자원 감시가 있으면 그 값을 쓴다 */
  disk: DiskProbe;
  tools: ToolProbe;
  resources?: ResourceStatusProvider | null | undefined;
  logs?: Pick<LogMaintenance, 'usage'> | null | undefined;
  version: { tag: string | null; commit: string | null };
  helpers?:
    | (() => Promise<{ rootd: HelperStatus; updater: HelperStatus; monitor: HelperStatus }>)
    | undefined;
  slackConfigured: boolean;
  /** 운영 반영(21절)이 진행 중이면 true. 전역 배너(13 3절)에 쓴다 */
  applying?: (() => boolean) | undefined;
  /** 배정 일시정지 변경 뒤 스케줄러를 깨운다 */
  onDispatchChanged?: (() => void) | undefined;
  /** 백업(14 7.1절). 없으면 `lastBackup`만 쓴다 */
  backup?: Pick<BackupService, 'last' | 'list' | 'runNow' | 'externalConfigured'> | undefined;
  /** 마지막 백업(`backup`이 없을 때) */
  lastBackup?: (() => { at: number; ok: boolean; sizeBytes: number } | null) | undefined;
}

const flagOn = (v: unknown): boolean => {
  if (v === true) return true;
  if (typeof v === 'object' && v !== null) {
    const o = v as Record<string, unknown>;
    return o.on === true || o.blocked === true || o.value === true;
  }
  return false;
};

export function registerSystemRoutes(api: FastifyInstance, d: SystemRouteDeps): void {
  const { repo } = d;
  let toolCache: ToolStatus[] | null = null;
  let checkedAt: number | null = null;

  async function refreshTools(): Promise<void> {
    toolCache = await d.tools.check();
    checkedAt = d.clock.now();
  }

  async function status() {
    if (toolCache === null) await refreshTools();
    const lim = readConcurrencyLimits(repo);
    const running = listRunningJobs(repo);
    const aiState = getServerState<{ blocked?: boolean; reason?: string }>(repo, 'ai_blocked');
    const aiBlocked =
      aiState && flagOn(aiState.value)
        ? {
            reason: aiState.value.reason ?? '',
            since: (aiState.value as { at?: number }).at ?? aiState.updatedAt,
          }
        : null;
    const lev = getOpenLimitEvent(repo);
    const free = await d.disk.freeBytes(d.dataRoot);
    const diskBlocked = flagOn(getServerState(repo, 'disk_blocked')?.value);
    const warnings: { code: string; message: string }[] = [];
    if (!d.slackConfigured) {
      warnings.push({
        code: 'no_external_alert',
        message: 'Slack이 설정되지 않아 서버 중단을 알릴 수 없습니다.',
      });
    }
    if (d.backup && !d.backup.externalConfigured()) {
      warnings.push({
        code: 'no_external_backup',
        message:
          '외부 백업이 없습니다(backup.externalDir 미설정). 24시간 복구 목표는 보장되지 않습니다.',
      });
    }
    const lastBk = d.backup?.last();
    if (lastBk && !lastBk.ok) {
      warnings.push({ code: 'backup_failed', message: '마지막 백업이 실패했습니다.' });
    }
    const usage = d.logs?.usage;
    if (usage?.warn) {
      warnings.push({
        code: 'logs_near_limit',
        message: `로그 합계가 한도(${Math.round(usage.maxBytes / 1e9)}GB)의 80%를 넘었습니다.`,
      });
    }
    if (diskBlocked) {
      warnings.push({
        code: 'disk_blocked',
        message: '디스크 여유가 부족해 새 작업 배정이 중단되었습니다.',
      });
    }
    for (const t of toolCache ?? []) {
      if (!t.ok)
        warnings.push({ code: `tool_${t.name}`, message: `${t.name}을(를) 사용할 수 없습니다.` });
    }
    const helpers = (await d.helpers?.()) ?? {
      rootd: 'not_installed' as const,
      updater: 'not_installed' as const,
      monitor: 'not_installed' as const,
    };
    return {
      dispatchPaused: flagOn(getServerState(repo, 'dispatch_paused')?.value),
      applying: d.applying?.() ?? false,
      aiBlocked,
      limit: lev ? { resumeAt: lev.resumeAt, detectedAt: lev.detectedAt } : null,
      running: {
        ai: running.filter((j) => j.resource === 'ai').length,
        build: running.filter((j) => j.resource === 'build').length,
      },
      max: { ai: lim.maxConcurrentRuns, build: lim.maxConcurrentBuilds },
      queued: listQueuedJobs(repo).length,
      resourcePaused: listResourcePausedJobs(repo).length,
      tools: toolCache ?? [],
      disk: { freeBytes: free, blocked: diskBlocked },
      helpers,
      version: d.version,
      warnings,
      lastBackup: d.backup
        ? (() => {
            const b = d.backup.last();
            return b ? { at: b.at, ok: b.ok, sizeBytes: b.sizeBytes } : null;
          })()
        : (d.lastBackup?.() ?? null),
      checkedAt,
    };
  }

  api.get('/system/status', async (request) => {
    adminId(request);
    return status();
  });

  api.post('/system/check', async (request) => {
    adminId(request);
    await refreshTools();
    return status();
  });

  api.put('/system/dispatch', async (request) => {
    const uid = adminId(request);
    const { paused } = parseWith(z.object({ paused: z.boolean() }), request.body);
    const was = flagOn(getServerState(repo, 'dispatch_paused')?.value);
    // 운영 반영이 배정을 멈춘 동안에는 재개할 수 없다(21절).
    if (!paused && getRunningSelfUpdate(repo)) {
      throw new ApiError(
        'update_in_progress',
        '운영 반영이 진행 중이라 배정을 재개할 수 없습니다.',
      );
    }
    if (paused !== was) {
      setServerState(repo, 'dispatch_paused', { on: paused });
      appendAudit(repo, {
        actorType: 'admin',
        actorId: uid,
        action: paused ? 'system.dispatch_pause' : 'system.dispatch_resume',
        targetType: 'system',
        before: { paused: was },
        after: { paused },
        result: 'success',
        ip: ipOf(request, d.clientIpHeader),
      });
      d.onDispatchChanged?.();
    }
    return status();
  });

  // 14 7.1절: 백업 목록·지금 백업. 파일 경로는 내보내지 않고 웹에서 내려받게 하지 않는다.
  api.get('/system/backups', async (request) => {
    adminId(request);
    const b = d.backup;
    if (!b) return { items: [], last: null, externalConfigured: false };
    return {
      items: b.list().map((e) => ({
        kind: e.kind,
        name: e.name,
        createdAt: e.createdAt,
        sizeBytes: e.sizeBytes,
      })),
      last: b.last(),
      externalConfigured: b.externalConfigured(),
    };
  });

  api.post('/system/backups', async (request, reply) => {
    const uid = adminId(request);
    if (!d.backup) throw new ApiError('unavailable', '백업 기능이 연결되어 있지 않습니다.');
    const r = await d.backup.runNow();
    appendAudit(repo, {
      actorType: 'admin',
      actorId: uid,
      action: 'system.backup',
      targetType: 'system',
      after: { ok: r.ok },
      result: r.ok ? 'success' : 'failure',
      ip: ipOf(request, d.clientIpHeader),
    });
    return reply.code(r.ok ? 201 : 500).send({ last: r });
  });
}
