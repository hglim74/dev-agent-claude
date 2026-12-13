import path from 'node:path';
import { SystemClock } from '../../src/adapters/host/clock.js';
import { UlidGen } from '../../src/adapters/host/id-gen.js';
import {
  createAiSession,
  createComment,
  createProject,
  createTicket,
  enqueueJob,
  finishRun,
  startRun,
} from '../../src/db/repos/index.js';
import type { RepoDeps } from '../../src/db/repos/deps.js';
import { jobs } from '../../src/db/schema/index.js';
import { eq } from 'drizzle-orm';

// 14 6.2절 기준 부하 데이터 생성기(17 6.2절). `npm run seed:load`와 `test:load`가 함께 쓴다.

export interface SeedScale {
  projects: number;
  tickets: number;
  comments: number;
  runs: number;
}

/** 기준 부하(14 6.2절): 프로젝트 50, 티켓 10,000, 코멘트 200,000, run 20,000 */
export const FULL_SCALE: SeedScale = {
  projects: 50,
  tickets: 10_000,
  comments: 200_000,
  runs: 20_000,
};

export interface SeedResult extends SeedScale {
  /** 첫 프로젝트의 티켓 키 중 앞쪽 일부(요청 대상) */
  sampleKeys: string[];
  projectSlugs: string[];
  elapsedMs: number;
}

export function scaleFromEnv(env: NodeJS.ProcessEnv = process.env): SeedScale {
  const n = (k: string, d: number): number => {
    const v = Number(env[k]);
    return Number.isFinite(v) && v > 0 ? Math.floor(v) : d;
  };
  return {
    projects: n('LOAD_PROJECTS', FULL_SCALE.projects),
    tickets: n('LOAD_TICKETS', FULL_SCALE.tickets),
    comments: n('LOAD_COMMENTS', FULL_SCALE.comments),
    runs: n('LOAD_RUNS', FULL_SCALE.runs),
  };
}

export function seedDeps(db: RepoDeps['db']): RepoDeps {
  return { db, clock: new SystemClock(), ids: new UlidGen(new SystemClock()) };
}

/** 한 트랜잭션으로 부하 데이터를 만든다. 티켓·코멘트·run은 프로젝트에 고르게 나눈다. */
export function seedLoadData(
  base: RepoDeps,
  scale: SeedScale,
  opts: { folderRoot: string },
): SeedResult {
  const started = performance.now();
  const sampleKeys: string[] = [];
  const projectSlugs: string[] = [];
  base.db.transaction((tx) => {
    const deps: RepoDeps = { ...base, db: tx as never };
    const projectIds: string[] = [];
    for (let p = 0; p < scale.projects; p++) {
      const slug = `load-${String(p).padStart(2, '0')}`;
      const row = createProject(deps, {
        slug,
        ticketPrefix: `L${String(p).padStart(2, '0')}`,
        name: `부하 프로젝트 ${p}`,
        stack: 'node',
        folderPath: path.join(opts.folderRoot, slug),
        status: 'active',
        createdVia: 'onboarding',
      });
      projectIds.push(row.id);
      projectSlugs.push(slug);
    }
    const commentsPerTicket = Math.max(1, Math.ceil(scale.comments / scale.tickets));
    const ticketRows: { id: string; projectId: string }[] = [];
    let madeComments = 0;
    for (let i = 0; i < scale.tickets; i++) {
      const projectId = projectIds[i % projectIds.length]!;
      const t = createTicket(deps, {
        projectId,
        type: 'issue',
        title: `부하 티켓 ${i}`,
        description: '부하 시험용 설명 '.repeat(5),
        origin: 'admin',
      });
      ticketRows.push({ id: t.id, projectId });
      if (sampleKeys.length < 50 && projectId === projectIds[0]) sampleKeys.push(t.key);
      for (let c = 0; c < commentsPerTicket && madeComments < scale.comments; c++, madeComments++) {
        createComment(deps, {
          ticketId: t.id,
          author: 'admin',
          kind: 'note',
          body: `코멘트 ${c}`,
          source: 'web',
        });
      }
    }
    // run: 티켓마다 세션 1개를 공유하고, 작업은 하나씩 끝내 가며 만든다(활성 작업 중복 인덱스).
    const sessions = new Map<string, string>();
    for (let r = 0; r < scale.runs && ticketRows.length > 0; r++) {
      const t = ticketRows[r % ticketRows.length]!;
      let sessionId = sessions.get(t.id);
      if (!sessionId) {
        sessionId = deps.ids.next();
        createAiSession(deps, {
          id: sessionId,
          projectId: t.projectId,
          ticketId: t.id,
          cwd: opts.folderRoot,
          persona: 'impl_general',
        });
        sessions.set(t.id, sessionId);
      }
      const job = enqueueJob(deps, {
        projectId: t.projectId,
        ticketId: t.id,
        kind: 'implement',
        resource: 'ai',
        persona: 'impl_general',
      });
      const run = startRun(deps, {
        jobId: job.id,
        projectId: t.projectId,
        ticketId: t.id,
        sessionId,
        persona: 'impl_general',
        config: {},
        input: {},
        logDir: path.join(opts.folderRoot, 'logs', String(r)),
      });
      finishRun(deps, run.id, { status: 'succeeded', exitCode: 0, turns: 3, costUsd: 0.01 });
      tx.update(jobs)
        .set({ state: 'succeeded', finishedAt: deps.clock.now() })
        .where(eq(jobs.id, job.id))
        .run();
    }
  });
  return { ...scale, sampleKeys, projectSlugs, elapsedMs: performance.now() - started };
}
