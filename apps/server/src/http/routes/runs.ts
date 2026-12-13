import path from 'node:path';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { inArray } from 'drizzle-orm';
import { z } from 'zod';
import { COMMAND_KINDS, RUN_STATUSES } from '@devserver/shared';
import type { Masker } from '../../config/secrets/index.js';
import {
  findTicketByKeyAnywhere,
  getCommandRun,
  getRun,
  getTicket,
  listAuditPage,
  listCommandRunsPage,
  listJobsPage,
  listRunsPage,
  type CommandRunRow,
  type JobRow,
  type RepoDeps,
  type RunRow,
} from '../../db/repos/index.js';
import { tickets } from '../../db/schema/index.js';
import { findLogFile, readLogText, resolveInsideData } from '../../logs/files.js';
import { ApiError, notFound, parseWith } from '../errors.js';
import { buildPage, cursorFingerprint, decodeCursor, parsePageQuery } from '../pagination.js';
import { adminId } from './helpers.js';

// 12 11.1절: run·작업·명령 실행 기록과 원본 로그 내려받기, 감사 로그 조회(관리자).
// 원본 로그는 마스킹된 저장본이지만 내려줄 때 한 번 더 마스킹한다(SEC-32). 파일이 지워졌으면 `410 log_expired`.

const RunQuery = z.object({
  projectId: z.string().min(1).optional(),
  ticketId: z.string().min(1).optional(),
  status: z.enum(RUN_STATUSES).optional(),
  from: z.coerce.number().int().optional(),
  to: z.coerce.number().int().optional(),
});
const CommandQuery = z.object({
  jobId: z.string().min(1).optional(),
  ticketId: z.string().min(1).optional(),
  kind: z.enum(COMMAND_KINDS).optional(),
});
const AuditQuery = z.object({
  from: z.coerce.number().int().optional(),
  to: z.coerce.number().int().optional(),
  action: z.string().min(1).optional(),
  targetType: z.string().min(1).optional(),
  targetId: z.string().min(1).optional(),
  projectId: z.string().min(1).optional(),
  result: z.enum(['success', 'failure', 'denied']).optional(),
});
const LogFileQuery = z.object({ file: z.enum(['prompt', 'args', 'stream', 'stderr', 'result']) });

export const RUN_LOG_FILES = {
  prompt: { name: 'prompt.md', type: 'text/markdown; charset=utf-8' },
  args: { name: 'args.json', type: 'application/json; charset=utf-8' },
  stream: { name: 'stream.jsonl', type: 'application/x-ndjson; charset=utf-8' },
  stderr: { name: 'stderr.log', type: 'text/plain; charset=utf-8' },
  result: { name: 'result.json', type: 'application/json; charset=utf-8' },
} as const;

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export const runDto = (r: RunRow) => ({
  id: r.id,
  jobId: r.jobId,
  projectId: r.projectId,
  ticketId: r.ticketId,
  sessionId: r.sessionId,
  attemptNo: r.attemptNo,
  status: r.status,
  interruptReason: r.interruptReason,
  persona: r.persona,
  model: r.model,
  exitCode: r.exitCode,
  verifyExitCode: r.verifyExitCode,
  turns: r.turns,
  costUsd: r.costUsd,
  headBefore: r.headBefore,
  headAfter: r.headAfter,
  failureSummary: r.failureSummary,
  startedAt: r.startedAt,
  endedAt: r.endedAt,
});

/** 목록·상세에 티켓키를 함께 내려 화면이 티켓을 다시 조회하지 않게 한다. */
function ticketKeys(repo: RepoDeps, ids: string[]): Map<string, string> {
  const uniq = [...new Set(ids)];
  if (uniq.length === 0) return new Map();
  const rows = repo.db
    .select({ id: tickets.id, key: tickets.key })
    .from(tickets)
    .where(inArray(tickets.id, uniq))
    .all();
  return new Map(rows.map((r) => [r.id, r.key]));
}

export const commandRunDto = (c: CommandRunRow) => ({
  id: c.id,
  jobId: c.jobId,
  runId: c.runId,
  kind: c.kind,
  command: c.command,
  status: c.status,
  interruptReason: c.interruptReason,
  exitCode: c.exitCode,
  startedAt: c.startedAt,
  endedAt: c.endedAt,
});

export const jobDto = (j: JobRow) => ({
  id: j.id,
  projectId: j.projectId,
  ticketId: j.ticketId,
  kind: j.kind,
  resource: j.resource,
  persona: j.persona,
  state: j.state,
  waitReason: j.waitReason,
  retryCount: j.retryCount,
  limitWaitCount: j.limitWaitCount,
  interruptCount: j.interruptCount,
  pauseCause: j.pauseCause,
  pausedAt: j.pausedAt,
  queuedAt: j.queuedAt,
  createdAt: j.createdAt,
  finishedAt: j.finishedAt,
});

export interface RunRouteDeps {
  repo: RepoDeps;
  dataRoot: string;
  masker?: Masker | undefined;
}

export function resolveTicketRef(repo: RepoDeps, ref: string) {
  const t = getTicket(repo, ref) ?? findTicketByKeyAnywhere(repo, ref);
  if (!t) throw notFound();
  return t;
}

export function registerRunRoutes(api: FastifyInstance, d: RunRouteDeps): void {
  const { repo } = d;
  const mask = <T>(v: T): T => (d.masker ? d.masker.maskValue(v) : v);

  api.get('/runs', async (request) => {
    adminId(request);
    const q = parseWith(RunQuery, request.query);
    const page = parsePageQuery(request.query);
    const fp = cursorFingerprint({ list: 'runs', ...q });
    const before = page.cursor ? decodeCursor(page.cursor, fp) : undefined;
    const ticketId = q.ticketId ? resolveTicketRef(repo, q.ticketId).id : undefined;
    const rows = listRunsPage(repo, {
      ...(q.projectId ? { projectId: q.projectId } : {}),
      ...(ticketId ? { ticketId } : {}),
      ...(q.status ? { status: q.status } : {}),
      ...(q.from !== undefined ? { from: q.from } : {}),
      ...(q.to !== undefined ? { to: q.to } : {}),
      ...(before ? { before: { at: Number(before.sort), id: before.id } } : {}),
      limit: page.limit + 1,
    });
    const p = buildPage(rows, page.limit, fp, (r) => ({ sort: r.startedAt, id: r.id }));
    const keys = ticketKeys(
      repo,
      p.items.map((r) => r.ticketId),
    );
    return {
      items: p.items.map((r) => ({ ...runDto(r), ticketKey: keys.get(r.ticketId) ?? null })),
      nextCursor: p.nextCursor,
    };
  });

  api.get<{ Params: { id: string } }>('/runs/:id', async (request) => {
    adminId(request);
    const run = getRun(repo, request.params.id);
    if (!run) throw notFound();
    const cmds = listCommandRunsPage(repo, { jobId: run.jobId, limit: 500 }).filter(
      (c) => c.runId === run.id || (c.runId === null && c.jobId === run.jobId),
    );
    return {
      run: {
        ...runDto(run),
        ticketKey: ticketKeys(repo, [run.ticketId]).get(run.ticketId) ?? null,
      },
      config: mask(parseJson(run.configJson)),
      input: mask(parseJson(run.inputJson)),
      commandRuns: cmds.map(commandRunDto),
    };
  });

  api.get<{ Params: { id: string } }>('/runs/:id/log', async (request, reply) => {
    adminId(request);
    const { file } = parseWith(LogFileQuery, request.query);
    const run = getRun(repo, request.params.id);
    if (!run) throw notFound();
    const dir = resolveInsideData(d.dataRoot, run.logDir);
    const meta = RUN_LOG_FILES[file];
    const found = dir ? await findLogFile(path.join(dir, meta.name)) : null;
    if (!found) throw new ApiError('log_expired', '로그 보존 기간이 지나 파일이 삭제되었습니다.');
    return sendMasked(reply, found, meta.type, `${run.id}-${meta.name}`, d.masker);
  });

  api.get<{ Params: { ticket: string } }>('/tickets/:ticket/jobs', async (request) => {
    adminId(request);
    const t = resolveTicketRef(repo, request.params.ticket);
    const page = parsePageQuery(request.query);
    const fp = cursorFingerprint({ list: 'jobs', ticket: t.id });
    const before = page.cursor ? decodeCursor(page.cursor, fp) : undefined;
    const rows = listJobsPage(
      repo,
      t.id,
      before ? { at: Number(before.sort), id: before.id } : undefined,
      page.limit + 1,
    );
    const p = buildPage(rows, page.limit, fp, (r) => ({ sort: r.createdAt, id: r.id }));
    return { items: p.items.map(jobDto), nextCursor: p.nextCursor };
  });

  api.get('/command-runs', async (request) => {
    adminId(request);
    const q = parseWith(CommandQuery, request.query);
    const page = parsePageQuery(request.query);
    const fp = cursorFingerprint({ list: 'cmds', ...q });
    const before = page.cursor ? decodeCursor(page.cursor, fp) : undefined;
    const ticketId = q.ticketId ? resolveTicketRef(repo, q.ticketId).id : undefined;
    const rows = listCommandRunsPage(repo, {
      ...(q.jobId ? { jobId: q.jobId } : {}),
      ...(ticketId ? { ticketId } : {}),
      ...(q.kind ? { kind: q.kind } : {}),
      ...(before ? { before: { at: Number(before.sort), id: before.id } } : {}),
      limit: page.limit + 1,
    });
    const p = buildPage(rows, page.limit, fp, (r) => ({ sort: r.startedAt, id: r.id }));
    return { items: p.items.map(commandRunDto), nextCursor: p.nextCursor };
  });

  api.get<{ Params: { id: string } }>('/command-runs/:id/log', async (request, reply) => {
    adminId(request);
    const c = getCommandRun(repo, request.params.id);
    if (!c) throw notFound();
    const file = resolveInsideData(d.dataRoot, c.logPath);
    const found = file ? await findLogFile(file) : null;
    if (!found) throw new ApiError('log_expired', '로그 보존 기간이 지나 파일이 삭제되었습니다.');
    return sendMasked(reply, found, 'text/plain; charset=utf-8', `${c.id}.log`, d.masker);
  });

  api.get('/audit-logs', async (request) => {
    adminId(request);
    const q = parseWith(AuditQuery, request.query);
    const page = parsePageQuery(request.query);
    const fp = cursorFingerprint({ list: 'audit', ...q });
    const before = page.cursor ? decodeCursor(page.cursor, fp) : undefined;
    const rows = listAuditPage(repo, {
      ...q,
      ...(before ? { before: { at: Number(before.sort), id: before.id } } : {}),
      limit: page.limit + 1,
    });
    const p = buildPage(rows, page.limit, fp, (r) => ({ sort: r.createdAt, id: r.id }));
    return {
      items: p.items.map((a) => ({
        id: a.id,
        actorType: a.actorType,
        actorId: a.actorId,
        action: a.action,
        targetType: a.targetType,
        targetId: a.targetId,
        projectId: a.projectId,
        before: a.beforeJson ? mask(parseJson(a.beforeJson)) : null,
        after: a.afterJson ? mask(parseJson(a.afterJson)) : null,
        result: a.result,
        ip: a.ip,
        createdAt: a.createdAt,
      })),
      nextCursor: p.nextCursor,
    };
  });
}

async function sendMasked(
  reply: FastifyReply,
  found: Parameters<typeof readLogText>[0],
  type: string,
  fileName: string,
  masker: Masker | undefined,
) {
  const raw = await readLogText(found);
  const text = masker ? masker.mask(raw.toString('utf8')) : raw.toString('utf8');
  void reply
    .type(type)
    .header('Content-Disposition', `attachment; filename="${fileName.replace(/[^\w.-]/g, '_')}"`);
  return text;
}
