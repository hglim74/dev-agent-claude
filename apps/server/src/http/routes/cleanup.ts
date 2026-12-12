import type { FastifyInstance } from 'fastify';
import {
  ApproveCandidatesRequestSchema,
  CleanupItemsQuerySchema,
  StartCleanupRequestSchema,
} from '@devserver/shared';
import {
  getCleanupRun,
  getLatestScanRun,
  listCleanupRunItems,
  listCleanupRuns,
} from '../../db/repos/index.js';
import type { RepoDeps } from '../../db/repos/index.js';
import { toItemDto, toRunDto } from '../../cleanup/dto.js';
import { CANDIDATE_TTL_MS, type CleanupRunner } from '../../cleanup/runner.js';
import { notFound, parseWith } from '../errors.js';
import { buildPage, cursorFingerprint, decodeCursor, parsePageQuery } from '../pagination.js';
import { adminId, ipOf, reauthChecker } from './helpers.js';

// 12 11.5절: `/cleanup/*`(관리자). 자동 삭제 대상을 추가·지정하거나 임의 경로를 삭제하는 API는 없다.

export function registerCleanupRoutes(
  api: FastifyInstance,
  d: { runner: CleanupRunner; repo: RepoDeps; clientIpHeader: string },
): void {
  const { repo } = d;
  const runner = d.runner;

  api.get('/cleanup/status', async () => {
    const s = runner.settings();
    const scan = getLatestScanRun(repo);
    const cands = scan ? listCleanupRunItems(repo, scan.id, 'candidate') : [];
    const current = runner.currentRun();
    return {
      freeGb: await runner.freeGb(),
      startGb: s.startGb,
      targetGb: s.targetGb,
      autoDelete: s.autoDelete,
      currentRun: current ? toRunDto(current) : null,
      lastRun: runner.lastRun() ? toRunDto(runner.lastRun()!) : null,
      nextAutoAt: runner.nextAutoAtMs,
      candidates: {
        count: cands.length,
        totalBytes: cands.reduce((a, c) => a + c.sizeBytes, 0),
        scannedAt: scan?.scannedAt ?? null,
        partial: scan?.scanPartial === 1,
      },
      rootd: await runner.rootdStatus(),
    };
  });

  api.get('/cleanup/preview', async () => runner.preview());

  api.post('/cleanup/runs', { config: { idempotent: true } }, async (request, reply) => {
    parseWith(StartCleanupRequestSchema, request.body ?? {});
    const run = await runner.startRun('manual', {
      actorId: adminId(request),
      ip: ipOf(request, d.clientIpHeader) ?? undefined,
    });
    return reply.code(202).send({ cleanupRunId: run.id });
  });

  api.get('/cleanup/candidates', async () => {
    const scan = getLatestScanRun(repo);
    if (!scan || scan.scannedAt === null) {
      return { runId: null, scannedAt: null, expiresAt: null, partial: false, items: [] };
    }
    return {
      runId: scan.id,
      scannedAt: scan.scannedAt,
      expiresAt: scan.scannedAt + CANDIDATE_TTL_MS,
      partial: scan.scanPartial === 1,
      items: listCleanupRunItems(repo, scan.id, 'candidate').slice(0, 200).map(toItemDto),
    };
  });

  api.post(
    '/cleanup/candidates/approve',
    { config: { idempotent: true } },
    async (request, reply) => {
      reauthChecker(api, request, d.clientIpHeader)();
      const body = parseWith(ApproveCandidatesRequestSchema, request.body);
      const res = await runner.approve(body, {
        userId: adminId(request),
        ip: ipOf(request, d.clientIpHeader) ?? null,
      });
      return reply.code(202).send(res);
    },
  );

  api.get('/cleanup/runs', async (request) => {
    const page = parsePageQuery(request.query);
    const fp = cursorFingerprint({ list: 'cleanup_runs' });
    let rows = listCleanupRuns(repo, 5000); // 시작 시각 최신순
    if (page.cursor) {
      const pos = decodeCursor(page.cursor, fp);
      rows = rows.filter(
        (r) =>
          r.startedAt < Number(pos.sort) || (r.startedAt === Number(pos.sort) && r.id < pos.id),
      );
    }
    const p = buildPage(rows.slice(0, page.limit + 1), page.limit, fp, (r) => ({
      sort: r.startedAt,
      id: r.id,
    }));
    return { items: p.items.map(toRunDto), nextCursor: p.nextCursor };
  });

  api.get<{ Params: { id: string } }>('/cleanup/runs/:id/items', async (request) => {
    const run = getCleanupRun(repo, request.params.id);
    if (!run) throw notFound('정리 회차를 찾을 수 없습니다.');
    const q = parseWith(CleanupItemsQuerySchema, {
      state: (request.query as { state?: string }).state,
    });
    const page = parsePageQuery(request.query);
    const fp = cursorFingerprint({ list: 'cleanup_items', run: run.id, state: q.state });
    const all = listCleanupRunItems(repo, run.id, q.state);
    let start = 0;
    if (page.cursor) {
      const pos = decodeCursor(page.cursor, fp);
      const i = all.findIndex((x) => x.id === pos.id);
      start = i < 0 ? all.length : i + 1;
    }
    const p = buildPage(all.slice(start, start + page.limit + 1), page.limit, fp, (r) => ({
      sort: r.sizeBytes,
      id: r.id,
    }));
    return { items: p.items.map(toItemDto), nextCursor: p.nextCursor };
  });
}
