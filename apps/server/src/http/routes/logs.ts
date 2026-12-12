import path from 'node:path';
import zlib from 'node:zlib';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Clock } from '../../adapters/host/clock.js';
import type { Masker } from '../../config/secrets/index.js';
import {
  appendAudit,
  listComments,
  listCommandRunsPage,
  listIncidentsByFingerprint,
  listJobsByTicket,
  listRecentRunsOfTicket,
  listRunsPage,
  listTicketEvents,
  type RepoDeps,
} from '../../db/repos/index.js';
import { selfUpdates } from '../../db/schema/index.js';
import { eq } from 'drizzle-orm';
import { findLogFile, readLogText, resolveInsideData } from '../../logs/files.js';
import {
  DEFAULT_LOG_LIMIT,
  LOG_SOURCES,
  MAX_LOG_LIMIT,
  MAX_LOG_RANGE_MS,
  queryServerLogs,
  readDayLog,
} from '../../logs/server-logs.js';
import { buildZip, type ZipEntry } from '../../logs/zip.js';
import {
  sanitizeAccessPath,
  type ClientErrorLogger,
  type ServerLogger,
} from '../../logging/index.js';
import { ApiError, parseWith, validationFailed } from '../errors.js';
import { adminId, ipOf } from './helpers.js';
import { resolveTicketRef, runDto, commandRunDto, jobDto } from './runs.js';

// 12 11.3절·14 3.3·3.4절: 프론트 오류 수집, 서버 로그 조회·내려받기, 로그 수준, 진단 묶음.

export const CLIENT_ERROR_MAX_BYTES = 8 * 1024;
export const CLIENT_ERROR_PER_MINUTE = 20;
export const DIAGNOSTICS_MAX_BYTES = 100 * 1024 * 1024;

const ClientErrorSchema = z.object({
  message: z.string().max(4000),
  stack: z.string().max(6000).nullish(),
  route: z.string().max(500),
  appVersion: z.string().max(100),
  userAgent: z.string().max(500),
  at: z.number().int(),
  lastRequestId: z.string().max(64).nullish(),
});
const LogsQuery = z.object({
  source: z.enum(LOG_SOURCES).default('server'),
  level: z.enum(['fatal', 'error', 'warn', 'info', 'debug']).optional(),
  requestId: z.string().min(1).optional(),
  runId: z.string().min(1).optional(),
  ticketKey: z.string().min(1).optional(),
  from: z.coerce.number().int().optional(),
  to: z.coerce.number().int().optional(),
  limit: z.coerce.number().int().min(1).max(MAX_LOG_LIMIT).default(DEFAULT_LOG_LIMIT),
  cursor: z.string().min(1).max(512).optional(),
});
const DownloadQuery = z.object({
  source: z.enum(LOG_SOURCES).default('server'),
  date: z.string().regex(/^\d{4}-?\d{2}-?\d{2}$/),
});

export interface LogRouteDeps {
  repo: RepoDeps;
  dataRoot: string;
  clock: Clock;
  clientIpHeader: string;
  masker?: Masker | undefined;
  serverLog: Pick<ServerLogger, 'setLevel' | 'enableTemporaryDebug'>;
  clientErrors: Pick<ClientErrorLogger, 'log'>;
  appVersion: string;
  /** 도구 버전(진단 묶음 `versions.json`) */
  toolVersions?: () => unknown;
}

function encodeLogCursor(c: { file: string; line: number }): string {
  return Buffer.from(JSON.stringify(c), 'utf8').toString('base64url');
}
function decodeLogCursor(s: string): { file: string; line: number } {
  try {
    const v = JSON.parse(Buffer.from(s, 'base64url').toString('utf8')) as {
      file?: unknown;
      line?: unknown;
    };
    if (typeof v.file === 'string' && typeof v.line === 'number') {
      return { file: v.file, line: v.line };
    }
  } catch {
    /* 아래 오류 */
  }
  throw new ApiError('invalid_cursor', '커서가 올바르지 않습니다.');
}

export function registerLogRoutes(api: FastifyInstance, d: LogRouteDeps): void {
  const { repo } = d;
  const mask = <T>(v: T): T => (d.masker ? d.masker.maskValue(v) : v);
  // 세션당 분당 20건(14 1절). 슬라이딩 창을 메모리에 둔다.
  const windows = new Map<string, number[]>();

  api.post('/client-errors', async (request, reply) => {
    const uid = adminId(request);
    if (Buffer.byteLength(JSON.stringify(request.body ?? {}), 'utf8') > CLIENT_ERROR_MAX_BYTES) {
      throw new ApiError('payload_too_large', '오류 보고는 8KB까지입니다.');
    }
    const body = parseWith(ClientErrorSchema, request.body);
    const key = request.authSession?.id ?? uid;
    const now = d.clock.now();
    const win = (windows.get(key) ?? []).filter((t) => now - t < 60_000);
    if (win.length >= CLIENT_ERROR_PER_MINUTE) {
      windows.set(key, win);
      throw new ApiError('rate_limited', '오류 보고가 너무 잦습니다.', {
        headers: { 'Retry-After': '60' },
      });
    }
    win.push(now);
    windows.set(key, win);
    d.clientErrors.log({
      clientMessage: mask(body.message),
      stack: body.stack ? mask(body.stack) : undefined,
      route: sanitizeAccessPath(body.route.split('#')[0] ?? body.route),
      clientVersion: body.appVersion,
      userAgent: body.userAgent,
      clientAt: body.at,
      lastRequestId: body.lastRequestId ?? undefined,
      ip: ipOf(request, d.clientIpHeader),
    });
    return reply.code(204).send();
  });

  api.get('/system/logs', async (request) => {
    adminId(request);
    const q = parseWith(LogsQuery, request.query);
    const now = d.clock.now();
    const to = q.to ?? now;
    const from = q.from ?? to - MAX_LOG_RANGE_MS;
    if (to < from || to - from > MAX_LOG_RANGE_MS) {
      throw validationFailed([{ path: 'from', message: 'from~to는 최대 7일입니다.' }]);
    }
    const r = await queryServerLogs(
      d.dataRoot,
      {
        source: q.source,
        ...(q.level ? { level: q.level } : {}),
        ...(q.requestId ? { requestId: q.requestId } : {}),
        ...(q.runId ? { runId: q.runId } : {}),
        ...(q.ticketKey ? { ticketKey: q.ticketKey } : {}),
        from,
        to,
        limit: q.limit,
        ...(q.cursor ? { after: decodeLogCursor(q.cursor) } : {}),
      },
      d.masker,
    );
    return { items: r.items, nextCursor: r.next ? encodeLogCursor(r.next) : null };
  });

  api.get('/system/logs/download', async (request, reply) => {
    adminId(request);
    const q = parseWith(DownloadQuery, request.query);
    const date = q.date.replaceAll('-', '');
    const raw = await readDayLog(d.dataRoot, q.source, date, d.masker);
    if (!raw) throw new ApiError('log_expired', '해당 날짜의 로그가 없습니다.');
    void reply
      .type('application/gzip')
      .header('Content-Disposition', `attachment; filename="${q.source}-${date}.jsonl.gz"`);
    return zlib.gzipSync(raw);
  });

  api.put('/system/log-level', async (request, reply) => {
    const uid = adminId(request);
    const { level } = parseWith(z.object({ level: z.enum(['info', 'debug']) }), request.body);
    if (level === 'debug') d.serverLog.enableTemporaryDebug();
    else d.serverLog.setLevel('info');
    appendAudit(repo, {
      actorType: 'admin',
      actorId: uid,
      action: 'system.log_level',
      targetType: 'system',
      after: { level },
      result: 'success',
      ip: ipOf(request, d.clientIpHeader),
    });
    return reply.code(204).send();
  });

  api.get<{ Params: { ticket: string } }>(
    '/tickets/:ticket/diagnostics',
    async (request, reply) => {
      adminId(request);
      const t = resolveTicketRef(repo, request.params.ticket);
      const now = d.clock.now();
      const entries: ZipEntry[] = [];
      const json = (name: string, v: unknown): void => {
        entries.push({
          name,
          data: Buffer.from(JSON.stringify(mask(v), null, 2), 'utf8'),
          mtime: now,
        });
      };
      const manifest: {
        createdAt: number;
        ticketKey: string;
        excluded: string[];
        files: string[];
      } = {
        createdAt: now,
        ticketKey: t.key,
        excluded: [],
        files: [],
      };
      json('ticket.json', t);
      json('ticket-events.json', listTicketEvents(repo, t.id));
      json(
        'comments.json',
        listComments(repo, t.id, { includeDeleted: true }).map((c) => ({
          id: c.id,
          author: c.author,
          kind: c.kind,
          body: c.body,
          runId: c.runId,
          createdAt: c.createdAt,
          deletedAt: c.deletedAt,
        })),
      );
      json('jobs.json', listJobsByTicket(repo, t.id).map(jobDto));
      const allRuns = listRunsPage(repo, { ticketId: t.id, limit: 500 });
      json('runs.json', allRuns.map(runDto));
      json(
        'command-runs.json',
        listCommandRunsPage(repo, { ticketId: t.id, limit: 500 }).map(commandRunDto),
      );
      if (t.fingerprint) {
        json('incidents.json', listIncidentsByFingerprint(repo, t.fingerprint));
        json(
          'self-updates.json',
          repo.db.select().from(selfUpdates).where(eq(selfUpdates.ticketId, t.id)).all(),
        );
      }
      json('versions.json', { server: d.appVersion, tools: d.toolVersions?.() ?? null });

      // 서버 로그 줄(해당 티켓)
      const lines = await queryServerLogs(
        d.dataRoot,
        { source: 'server', ticketKey: t.key, limit: 5000 },
        d.masker,
      );
      entries.push({
        name: 'server-log.jsonl',
        data: Buffer.from(lines.items.map((l) => JSON.stringify(l)).join('\n'), 'utf8'),
        mtime: now,
      });

      // 마지막 5개 run과 실패한 run의 로그. 크기가 넘으면 오래된 run의 stream.jsonl부터 뺀다.
      const pick = new Map<string, (typeof allRuns)[number]>();
      for (const r of listRecentRunsOfTicket(repo, t.id, 5)) pick.set(r.id, r);
      for (const r of allRuns) if (r.status === 'failed') pick.set(r.id, r);
      const ordered = [...pick.values()].sort((a, b) => a.startedAt - b.startedAt);
      const logEntries: { run: string; file: string; entry: ZipEntry }[] = [];
      for (const r of ordered) {
        const dir = resolveInsideData(d.dataRoot, r.logDir);
        if (!dir) continue;
        for (const f of ['prompt.md', 'args.json', 'stream.jsonl', 'stderr.log', 'result.json']) {
          const found = await findLogFile(path.join(dir, f));
          if (!found) continue;
          const text = (await readLogText(found)).toString('utf8');
          logEntries.push({
            run: r.id,
            file: f,
            entry: {
              name: `runs/${r.id}/${f}`,
              data: Buffer.from(d.masker ? d.masker.mask(text) : text, 'utf8'),
              mtime: now,
            },
          });
        }
      }
      let total = entries.reduce((a, e) => a + e.data.length, 0);
      total += logEntries.reduce((a, e) => a + e.entry.data.length, 0);
      for (const le of logEntries) {
        if (total <= DIAGNOSTICS_MAX_BYTES) break;
        if (le.file === 'stream.jsonl') {
          total -= le.entry.data.length;
          le.entry = { ...le.entry, data: Buffer.alloc(0) };
          manifest.excluded.push(le.entry.name);
        }
      }
      for (const le of logEntries) if (le.entry.data.length > 0) entries.push(le.entry);
      manifest.files = entries.map((e) => e.name);
      entries.unshift({
        name: 'manifest.json',
        data: Buffer.from(JSON.stringify(manifest, null, 2), 'utf8'),
        mtime: now,
      });
      void reply
        .type('application/zip')
        .header('Content-Disposition', `attachment; filename="diagnostics-${t.key}.zip"`);
      return buildZip(entries);
    },
  );
}
