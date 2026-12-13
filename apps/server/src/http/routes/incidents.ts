import type { FastifyInstance } from 'fastify';
import { IncidentGradeRequestSchema, IncidentListQuerySchema } from '@devserver/shared';
import {
  countApprovalWaiting,
  countOpenIncidentsByGrade,
  countSuppressedSince,
  getSetting,
  getSystemProject,
  getTicket,
  listIncidentTicketsByIds,
  listSelfUpdates,
  queryIncidents,
  type RepoDeps,
} from '../../db/repos/index.js';
import type { IncidentRow, SelfUpdateRow } from '../../db/repos/housekeeping.js';
import type { SelfHealService } from '../../selfheal/ticket-factory.js';
import { DAY_MS } from '../../selfheal/rate-limit.js';
import { svcError } from '../../workflows/errors.js';
import type { TicketService } from '../../workflows/ticket-service.js';
import { parseWith } from '../errors.js';
import { buildPage, cursorFingerprint, decodeCursor, parsePageQuery } from '../pagination.js';
import { adminId, ipOf, reauthChecker } from './helpers.js';

// 12 11.6절(일부): 자가 장애 목록·상태·"확인"·등급 변경. 티켓을 만드는 API는 없다(서버 내부 생성).

export type UpdaterState = 'ok' | 'not_installed' | 'error';

export interface IncidentRouteDeps {
  repo: RepoDeps;
  service: SelfHealService;
  tickets: TicketService;
  clientIpHeader: string;
  /** 업데이트 프로세스 설치·상태(Step 51에서 채움). 없으면 `not_installed` */
  updater?: () => UpdaterState;
  version?: () => { tag: string; commit: string | null };
  /** 진행 중인 반영(없으면 null) */
  currentUpdate?: () => SelfUpdateRow | null;
  /** 반영 화면(S-28) 조회. 업데이트 흐름(Step 51)이 연결되지 않은 시험 구성에서는 없다. */
  apply?: {
    view(ticketId: string): Promise<unknown>;
    diff(ticketId: string): Promise<unknown>;
    updateDto(u: SelfUpdateRow, ticketKey: string | null): unknown;
  };
}

export function incidentDto(row: IncidentRow, ticketKey: string | null): Record<string, unknown> {
  let detail: unknown = {};
  try {
    detail = JSON.parse(row.detailJson);
  } catch {
    detail = {};
  }
  return {
    id: row.id,
    fingerprint: row.fingerprint,
    detector: row.detector,
    errorClass: row.errorClass,
    message: row.message,
    severity: row.severity,
    importance: row.importance,
    disposition: row.disposition,
    ticketId: row.ticketId,
    ticketKey,
    detail,
    occurredAt: row.occurredAt,
  };
}

export function registerIncidentRoutes(api: FastifyInstance, d: IncidentRouteDeps): void {
  const { repo } = d;

  api.get('/incidents', async (request) => {
    const q = parseWith(IncidentListQuerySchema, {
      disposition: (request.query as Record<string, unknown>).disposition,
      detector: (request.query as Record<string, unknown>).detector,
      fingerprint: (request.query as Record<string, unknown>).fingerprint,
      ticketId: (request.query as Record<string, unknown>).ticketId,
      from: (request.query as Record<string, unknown>).from,
      to: (request.query as Record<string, unknown>).to,
    });
    const page = parsePageQuery(request.query);
    const fp = cursorFingerprint({ list: 'incidents', ...q });
    let rows = queryIncidents(repo, q);
    if (page.cursor) {
      const pos = decodeCursor(page.cursor, fp);
      rows = rows.filter(
        (r) =>
          r.occurredAt < Number(pos.sort) || (r.occurredAt === Number(pos.sort) && r.id < pos.id),
      );
    }
    const p = buildPage(rows.slice(0, page.limit + 1), page.limit, fp, (r) => ({
      sort: r.occurredAt,
      id: r.id,
    }));
    const keys = new Map(
      listIncidentTicketsByIds(repo, [
        ...new Set(p.items.map((r) => r.ticketId).filter((x): x is string => x !== null)),
      ]).map((t) => [t.id, t.key]),
    );
    return {
      items: p.items.map((r) => incidentDto(r, r.ticketId ? (keys.get(r.ticketId) ?? null) : null)),
      nextCursor: p.nextCursor,
    };
  });

  api.get('/self-heal/status', async () => {
    const now = repo.clock.now();
    const cur = d.currentUpdate?.() ?? null;
    const v = d.version?.() ?? { tag: '', commit: null };
    return {
      enabled: getSetting<boolean>(repo, { scope: 'global' }, 'selfHeal.enabled') ?? true,
      autoApply: getSetting<boolean>(repo, { scope: 'global' }, 'selfHeal.autoApply') ?? true,
      updater: d.updater?.() ?? 'not_installed',
      version: v,
      systemProjectStatus: getSystemProject(repo)?.status ?? null,
      openByGrade: countOpenIncidentsByGrade(repo),
      approvalWaiting: countApprovalWaiting(repo),
      suppressed24h: countSuppressedSince(repo, now - DAY_MS),
      currentUpdate: cur
        ? {
            id: cur.id,
            ticketId: cur.ticketId,
            fromCommitSha: cur.fromCommitSha,
            toCommitSha: cur.toCommitSha,
            tagName: cur.tagName,
            mode: cur.mode,
            step: cur.step,
            requestedAt: cur.requestedAt,
          }
        : null,
    };
  });

  // 12 11.6절: 운영 반영 조회(관리자). 쓰기는 `/approvals/{id}/approve|reject`와 `/tickets/{t}/revert`뿐이다.
  api.get<{ Params: { ticket: string } }>('/tickets/:ticket/apply', async (request) => {
    if (!d.apply) throw svcError('not_found', '운영 반영 기능이 연결되어 있지 않습니다.');
    return d.apply.view(d.tickets.detail(request.params.ticket).id);
  });

  api.get<{ Params: { ticket: string } }>('/tickets/:ticket/apply/diff', async (request) => {
    if (!d.apply) throw svcError('not_found', '운영 반영 기능이 연결되어 있지 않습니다.');
    return d.apply.diff(d.tickets.detail(request.params.ticket).id);
  });

  api.get('/self-updates', async (request) => {
    const page = parsePageQuery(request.query);
    const fp = cursorFingerprint({ list: 'self-updates' });
    let rows = listSelfUpdates(repo);
    if (page.cursor) {
      const pos = decodeCursor(page.cursor, fp);
      rows = rows.filter(
        (r) =>
          r.requestedAt < Number(pos.sort) || (r.requestedAt === Number(pos.sort) && r.id < pos.id),
      );
    }
    const p = buildPage(rows.slice(0, page.limit + 1), page.limit, fp, (r) => ({
      sort: r.requestedAt,
      id: r.id,
    }));
    const keys = new Map(
      listIncidentTicketsByIds(repo, [
        ...new Set(p.items.map((r) => r.ticketId).filter((x): x is string => x !== null)),
      ]).map((t) => [t.id, t.key]),
    );
    return {
      items: p.items.map((r) =>
        d.apply?.updateDto(r, r.ticketId ? (keys.get(r.ticketId) ?? null) : null),
      ),
      nextCursor: p.nextCursor,
    };
  });

  api.post<{ Params: { ticket: string } }>('/tickets/:ticket/incident/ack', async (request) => {
    const t = d.tickets.detail(request.params.ticket);
    d.service.acknowledge(t.id, adminId(request), ipOf(request, d.clientIpHeader));
    return d.tickets.detail(t.id);
  });

  api.put<{ Params: { ticket: string } }>(
    '/tickets/:ticket/incident/grade',
    { config: { idempotent: true } },
    async (request) => {
      reauthChecker(api, request, d.clientIpHeader)();
      const body = parseWith(IncidentGradeRequestSchema, request.body);
      const t = d.tickets.detail(request.params.ticket);
      if (!getTicket(repo, t.id)) throw svcError('not_found', '티켓을 찾을 수 없습니다.');
      d.service.changeGrade(
        t.id,
        body.grade,
        body.expectedGrade,
        adminId(request),
        ipOf(request, d.clientIpHeader),
      );
      return d.tickets.detail(t.id);
    },
  );
}
