import { FakeClock } from '../../src/adapters/host/clock.js';
import { SequentialIdGen } from '../../src/adapters/host/id-gen.js';
import { openDb, type DbHandle } from '../../src/db/client.js';
import { runMigrations } from '../../src/db/migrate.js';
import {
  createAiSession,
  createProject,
  startRun,
  markJobRunning,
  type RunRow,
  createTicket,
  enqueueJob,
  updateProjectStatus,
  type CreateTicketInput,
  type EnqueueJobInput,
  type JobRow,
  type RepoDeps,
  type TicketRow,
} from '../../src/db/repos/index.js';
import type { ActiveProcess, JobContext, JobResult } from '../../src/engine/job-runner.js';
import type { ModuleLogger } from '../../src/logging/index.js';

// 큐·스케줄러·복구 시험이 함께 쓰는 장면 도구.

export const nullLog: ModuleLogger = {
  fatal() {},
  error() {},
  warn() {},
  info() {},
  debug() {},
};

/** `sleep`이 시각을 바로 앞으로 돌리는 시계(복구의 대기 루프 시험용) */
export class AutoClock extends FakeClock {
  override sleep(ms: number): Promise<void> {
    this.advance(ms);
    return Promise.resolve();
  }
}

export interface Kit {
  h: DbHandle;
  repo: RepoDeps;
  clock: FakeClock;
  project(
    slug?: string,
    status?: 'active' | 'setup' | 'archived',
  ): ReturnType<typeof createProject>;
  ticket(projectId: string, over?: Partial<CreateTicketInput>): TicketRow;
  /** 자가 장애 티켓(`issue`·`system`, fingerprint 필요) */
  incident(projectId: string): TicketRow;
  job(ticket: TicketRow, over?: Partial<EnqueueJobInput>): JobRow;
  /** 작업을 `running`으로 만들고(선택) `running` run 1개를 붙인다 */
  running(job: JobRow, withRun?: boolean): { job: JobRow; run: RunRow | null };
}

export async function makeKit(clock: FakeClock = new FakeClock()): Promise<Kit> {
  const h = openDb({ file: ':memory:' });
  await runMigrations(h);
  const repo: RepoDeps = { db: h.db, clock, ids: new SequentialIdGen() };
  let n = 0;
  return {
    h,
    repo,
    clock,
    project(slug = `p${++n}`, status = 'active') {
      const p = createProject(repo, {
        slug,
        ticketPrefix: slug.toUpperCase().slice(0, 4),
        name: slug,
        stack: 'node',
        folderPath: `/work/${slug}`,
        createdVia: 'onboarding',
      });
      if (status !== 'setup') updateProjectStatus(repo, p.id, status);
      return { ...p, status };
    },
    ticket(projectId, over = {}) {
      return createTicket(repo, {
        projectId,
        origin: 'admin',
        title: 't',
        type: 'new_dev',
        ...over,
      });
    },
    incident(projectId) {
      // fingerprint 열은 createTicket이 채우지 않으므로 CHECK를 잠시 끄고 만든다
      h.sqlite.pragma('ignore_check_constraints = ON');
      try {
        const t = createTicket(repo, { projectId, origin: 'system', title: 'inc', type: 'issue' });
        h.sqlite
          .prepare('UPDATE tickets SET fingerprint = ? WHERE id = ?')
          .run(`${t.id}`.padStart(64, 'f'), t.id);
        return t;
      } finally {
        h.sqlite.pragma('ignore_check_constraints = OFF');
      }
    },
    running(job, withRun = true) {
      markJobRunning(repo, job.id, { portSlot: null });
      const cur = { ...job, state: 'running' as const };
      if (!withRun) return { job: cur, run: null };
      const session = createAiSession(repo, {
        id: repo.ids.next(),
        projectId: job.projectId,
        ticketId: job.ticketId,
        cwd: '/work',
        persona: job.persona ?? 'impl_general',
      });
      const run = startRun(repo, {
        jobId: job.id,
        projectId: job.projectId,
        ticketId: job.ticketId,
        sessionId: session.id,
        persona: job.persona ?? 'impl_general',
        config: {},
        input: {},
        logDir: `/logs/${job.id}`,
      });
      return { job: cur, run };
    },
    job(ticket, over = {}) {
      const resource = over.resource ?? 'ai';
      return enqueueJob(repo, {
        projectId: ticket.projectId,
        ticketId: ticket.id,
        kind: 'implement',
        resource,
        persona: resource === 'ai' ? 'impl_backend' : undefined,
        ...over,
      });
    },
  };
}

/** 시험이 결과를 직접 내려 주는 실행기 */
export class ManualExecutor {
  readonly started: JobContext[] = [];
  private readonly resolvers = new Map<string, (r: JobResult) => void>();

  execute = (ctx: JobContext): Promise<JobResult> => {
    this.started.push(ctx);
    return new Promise((resolve) => this.resolvers.set(ctx.job.id, resolve));
  };

  finish(jobId: string, result: JobResult): void {
    const r = this.resolvers.get(jobId);
    if (!r) throw new Error(`실행 중이 아님: ${jobId}`);
    this.resolvers.delete(jobId);
    r(result);
  }

  ctxOf(jobId: string): JobContext {
    const c = this.started.find((s) => s.job.id === jobId);
    if (!c) throw new Error(`시작되지 않음: ${jobId}`);
    return c;
  }
}

export function fakeProc(pgid: number, killed: string[] = []): ActiveProcess {
  return { pid: pgid, pgid, kill: (sig) => void killed.push(`${pgid}:${sig}`) };
}

export const tick = (): Promise<void> => new Promise((r) => setImmediate(r));
