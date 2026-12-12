import { and, desc, eq, gte, inArray, isNotNull, notInArray, type SQL } from 'drizzle-orm';
import { KANBAN_COLUMNS, PRIORITIES, TERMINAL_STATUSES, kanbanColumnOf } from '@devserver/shared';
import { readConcurrencyLimits } from '../queue/limits.js';
import {
  getLatestScanRun,
  getOpenLimitEvent,
  getOpenDecisionRequest,
  getPendingApproval,
  getProject,
  getSystemProject,
  listCleanupRunItems,
  listProjects,
  listQueuedJobs,
  listResourcePausedJobs,
  listRunningJobs,
  type RepoDeps,
  type TicketRow,
} from '../db/repos/index.js';
import { comments, runs, selfUpdates, tickets } from '../db/schema/index.js';

/** 자원 감시 조회(구조 타입: workflows는 resources를 import하지 않는다, 02 6.2절) */
export interface ResourceViewProvider {
  status(): {
    memory: { availableGiB: number | null };
    load: { value: number | null };
    disk: { freeGb: number | null; blocked: boolean };
    slots: {
      ai: { running: number; max: number };
      build: { running: number; max: number };
    };
  };
  queuedByReason(): Record<string, number>;
}
import { approvalDto, commentDtos, decisionDto, ticketSummaries } from './dto.js';

// 04 9·10절, 12 11.3절: 대시보드 집계와 "내 응답 대기" 목록. 모두 DB 읽기뿐이다.

const DAY = 86_400_000;
const PRIORITY_RANK: Record<string, number> = { urgent: 0, high: 1, medium: 2, low: 3 };
const REQUEST_TYPES_EXCLUDED = ['subtask', 'setup'] as const;

export interface ViewDeps {
  repo: RepoDeps;
  resources?: ResourceViewProvider | null;
}

/** 응답 대기 대상: `waitingFor`가 answer·approval·action이거나 반영 승인 대기 중인 자가 장애 티켓 */
export function inboxTickets(repo: RepoDeps, projectId?: string): TicketRow[] {
  const where: SQL[] = [notInArray(tickets.status, [...TERMINAL_STATUSES])];
  if (projectId) where.push(eq(tickets.projectId, projectId));
  return repo.db
    .select()
    .from(tickets)
    .where(and(...where))
    .all()
    .filter(
      (t) =>
        t.waitingFor === 'answer' ||
        t.waitingFor === 'approval' ||
        t.waitingFor === 'action' ||
        t.applyState === 'approval_waiting',
    )
    .sort(
      (a, b) =>
        (PRIORITY_RANK[a.priority] ?? 9) - (PRIORITY_RANK[b.priority] ?? 9) ||
        (a.waitingSinceAt ?? a.updatedAt) - (b.waitingSinceAt ?? b.updatedAt) ||
        a.id.localeCompare(b.id),
    );
}

const clip = (s: string, n = 200): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

export function buildInbox(repo: RepoDeps) {
  const rows = inboxTickets(repo);
  const summaries = ticketSummaries(repo, rows);
  const items = rows.map((t, i) => {
    const decision = t.waitingFor === 'answer' ? getOpenDecisionRequest(repo, t.id) : undefined;
    const approval =
      t.waitingFor === 'approval' || t.applyState === 'approval_waiting'
        ? getPendingApproval(repo, t.id)
        : undefined;
    const err =
      t.waitingFor === 'action'
        ? repo.db
            .select()
            .from(comments)
            .where(and(eq(comments.ticketId, t.id), eq(comments.kind, 'error')))
            .orderBy(desc(comments.createdAt), desc(comments.id))
            .limit(1)
            .get()
        : undefined;
    const requestSummary = decision
      ? clip(decision.summary)
      : approval
        ? `${approval.kind} 승인 요청`
        : err
          ? clip(err.body)
          : t.holdReason
            ? `조치 필요: ${t.holdReason}`
            : '응답을 기다립니다.';
    return {
      ticket: summaries[i]!,
      projectName: getProject(repo, t.projectId)?.name ?? '',
      requestSummary,
      decision: decision ? decisionDto(decision) : null,
      approval: approval ? approvalDto(repo, approval) : null,
      errorCommentId: err?.id ?? null,
    };
  });
  return { items, count: items.length };
}

export function buildDashboard(d: ViewDeps, projectId?: string) {
  const { repo } = d;
  const now = repo.clock.now();
  const scoped = projectId !== undefined;
  const tix = repo.db
    .select()
    .from(tickets)
    .where(scoped ? eq(tickets.projectId, projectId) : undefined)
    .all() as TicketRow[];
  const req = tix.filter((t) => !(REQUEST_TYPES_EXCLUDED as readonly string[]).includes(t.type));
  const open = req.filter((t) => !(TERMINAL_STATUSES as readonly string[]).includes(t.status));
  const keyOf = new Map(tix.map((t) => [t.id, t.key]));

  const inbox = inboxTickets(repo, projectId);
  const waitSince = inbox.map((t) => t.waitingSinceAt ?? t.updatedAt);

  const runningRuns = repo.db
    .select()
    .from(runs)
    .where(and(eq(runs.status, 'running'), scoped ? eq(runs.projectId, projectId) : undefined))
    .all();
  const lim = readConcurrencyLimits(repo);
  const runningJobs = listRunningJobs(repo).filter((j) => !scoped || j.projectId === projectId);
  const allRunningJobs = scoped ? listRunningJobs(repo) : runningJobs;
  const slots = d.resources
    ? d.resources.status().slots
    : {
        ai: {
          running: allRunningJobs.filter((j) => j.resource === 'ai').length,
          max: lim.maxConcurrentRuns,
        },
        build: {
          running: allRunningJobs.filter((j) => j.resource === 'build').length,
          max: lim.maxConcurrentBuilds,
        },
      };

  const queuedJobs = listQueuedJobs(repo).filter((j) => !scoped || j.projectId === projectId);
  const queuedByReason: Record<string, number> = {};
  if (d.resources && !scoped) Object.assign(queuedByReason, d.resources.queuedByReason());

  const byColumn: Record<string, number> = Object.fromEntries(KANBAN_COLUMNS.map((c) => [c.id, 0]));
  for (const t of req) byColumn[kanbanColumnOf(t.status)]! += 1;
  const openByPriority: Record<string, number> = Object.fromEntries(PRIORITIES.map((p) => [p, 0]));
  for (const t of open) openByPriority[t.priority]! += 1;

  const doneIn = (days: number) =>
    req.filter(
      (t) => t.status === 'done' && t.completedAt !== null && t.completedAt >= now - days * DAY,
    );
  const d30 = doneIn(30);
  const lead = d30.map((t) => (t.completedAt as number) - t.createdAt);

  const runs7 = repo.db
    .select({ status: runs.status })
    .from(runs)
    .where(
      and(
        gte(runs.startedAt, now - 7 * DAY),
        inArray(runs.status, ['succeeded', 'failed']),
        scoped ? eq(runs.projectId, projectId) : undefined,
      ),
    )
    .all();
  const ok7 = runs7.filter((r) => r.status === 'succeeded').length;

  const cost = repo.db
    .select({ c: runs.costUsd })
    .from(runs)
    .where(
      and(
        gte(runs.startedAt, now - 30 * DAY),
        isNotNull(runs.costUsd),
        scoped ? eq(runs.projectId, projectId) : undefined,
      ),
    )
    .all();

  const failed = open.filter((t) => t.waitingFor === 'action' && t.holdReason === 'failed');

  const sys = getSystemProject(repo);
  const showHeal = !scoped || (sys !== undefined && sys.id === projectId);
  let selfHeal: unknown = null;
  if (showHeal) {
    const heal = tix.filter((t) => t.fingerprint !== null);
    const openByGrade: Record<string, number> = { critical: 0, high: 0, medium: 0, low: 0 };
    for (const t of heal) {
      if (!(TERMINAL_STATUSES as readonly string[]).includes(t.status)) {
        openByGrade[t.grade ?? 'low']! += 1;
      }
    }
    const ups = repo.db
      .select()
      .from(selfUpdates)
      .where(gte(selfUpdates.requestedAt, now - 7 * DAY))
      .all();
    selfHeal = {
      openByGrade,
      approvalWaiting: heal.filter((t) => t.applyState === 'approval_waiting').length,
      autoApplied7d: ups.filter((u) => u.mode === 'auto' && u.result === 'applied').length,
      rolledBack7d: ups.filter((u) => u.result === 'rolled_back').length,
    };
  }

  let resources: unknown = null;
  let cleanupCandidates: unknown = null;
  if (!scoped) {
    if (d.resources) {
      const s = d.resources.status();
      resources = {
        availableGiB: s.memory.availableGiB,
        load: s.load.value,
        diskFreeGb: s.disk.freeGb,
        diskBlocked: s.disk.blocked,
      };
    }
    const scan = getLatestScanRun(repo);
    const cands = scan ? listCleanupRunItems(repo, scan.id, 'candidate') : [];
    cleanupCandidates = {
      count: cands.length,
      totalBytes: cands.reduce((a, c) => a + c.sizeBytes, 0),
    };
  }

  const limit = getOpenLimitEvent(repo);
  const recent = repo.db
    .select()
    .from(comments)
    .where(
      scoped
        ? inArray(
            comments.ticketId,
            tix.map((t) => t.id),
          )
        : undefined,
    )
    .orderBy(desc(comments.createdAt), desc(comments.id))
    .limit(20)
    .all();

  return {
    waiting: {
      count: inbox.length,
      longestSinceAt: waitSince.length > 0 ? Math.min(...waitSince) : null,
    },
    running: runningRuns.map((r) => ({
      ticketKey: keyOf.get(r.ticketId) ?? r.ticketId,
      runId: r.id,
      persona: r.persona,
      startedAt: r.startedAt,
    })),
    slots,
    resourcePaused: listResourcePausedJobs(repo)
      .filter((j) => !scoped || j.projectId === projectId)
      .map((j) => ({
        ticketKey: keyOf.get(j.ticketId) ?? j.ticketId,
        cause: j.pauseCause,
        pausedAt: j.pausedAt,
      })),
    resources,
    cleanupCandidates,
    selfHeal,
    queued: queuedJobs.length,
    queuedByReason,
    limit: limit ? { resumeAt: limit.resumeAt, detectedAt: limit.detectedAt } : null,
    byColumn,
    openByPriority,
    throughput: { days7: doneIn(7).length, days30: d30.length },
    avgLeadTimeMs:
      lead.length > 0 ? Math.round(lead.reduce((a, b) => a + b, 0) / lead.length) : null,
    runSuccessRate7d: runs7.length > 0 ? ok7 / runs7.length : null,
    failed: ticketSummaries(repo, failed),
    costUsd30d: cost.length > 0 ? cost.reduce((a, c) => a + (c.c ?? 0), 0) : null,
    projects: scoped
      ? null
      : listProjects(repo).map((p) => {
          const pt = req.filter((t) => t.projectId === p.id);
          const popen = pt.filter(
            (t) => !(TERMINAL_STATUSES as readonly string[]).includes(t.status),
          );
          return {
            id: p.id,
            slug: p.slug,
            name: p.name,
            status: p.status,
            openTicketCount: popen.length,
            waitingCount: inbox.filter((t) => t.projectId === p.id).length,
            runningCount: runningRuns.filter((r) => r.projectId === p.id).length,
            lastActivityAt: p.lastActivityAt,
          };
        }),
    recentComments: commentDtos(repo, recent),
  };
}
