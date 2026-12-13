import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { FakeClock } from '../../src/adapters/host/clock.js';
import { SequentialIdGen } from '../../src/adapters/host/id-gen.js';
import { FakeNotifier } from '../../src/adapters/host/sd-notify.js';
import { FakeProcessTable } from '../../src/adapters/host/process-table.js';
import type { ServerEnv } from '../../src/config/index.js';
import {
  createProject,
  createTicket,
  enqueueJob,
  getJob,
  getRun,
  getTicket,
  listJobsByTicket,
  listRunningRuns,
  updateTicket,
} from '../../src/db/repos/index.js';
import type { ExecutorMap, JobResult } from '../../src/engine/job-runner.js';
import type { ResourceReading } from '../../src/resources/probe-linux.js';
import { startServer, type RunningServer } from '../../src/main.js';
import { getTestRoot } from '../harness/test-root.js';
import { ManualExecutor, tick } from '../harness/queue-kit.js';

// Step 40: 17 6.3절 RT-1~3의 자동화분. 시험 서버를 비정상(SIGKILL 상당)·정상(SIGTERM 상당)으로 끊고 다시 올려
// 중복 run·작업 0건, 재시도 횟수 불변, 3회 연속 중단 시 자동 재개 중단을 확인한다.
// 실제 프로세스 SIGKILL·`git push`·Play 지점은 사람 확인 목록(docs/acceptance/M1.md)에 둔다.

let n = 0;
function makeEnv(): ServerEnv {
  const root = path.join(getTestRoot().root, `queue-int-${++n}`);
  return {
    PORT: 8730,
    DATA_ROOT: path.join(root, 'data'),
    PUBLIC_ORIGIN: 'https://dev.example.test',
    CLIENT_IP_HEADER: 'x-forwarded-for',
    LOG_LEVEL: 'info',
    SESSION_SECRET: Buffer.alloc(32, 7).toString('base64'),
    VAPID_PUBLIC_KEY: 'pub',
    VAPID_PRIVATE_KEY: 'priv',
    VAPID_SUBJECT: 'mailto:a@b.test',
    SYSTEM_REPO_PATH: path.join(root, 'sys'),
  };
}

const GOOD_PROBE: { read(): Promise<ResourceReading> } = {
  read: () =>
    Promise.resolve({
      memoryGiB: 8,
      load: 0.1,
      loadAvg1: 1.2,
      cpuCount: 12,
      diskFreeGb: 100,
      failed: [],
    }),
};

function boot(
  env: ServerEnv,
  clock: FakeClock,
  ids: SequentialIdGen,
  executors: ExecutorMap,
  procs = new FakeProcessTable(),
  probe: { read(): Promise<ResourceReading> } = GOOD_PROBE,
) {
  return startServer({
    env,
    port: 0,
    clock,
    ids,
    notifier: new FakeNotifier(),
    dbFile: path.join(env.DATA_ROOT, '..', 'queue.sqlite'),
    watchdogMs: null,
    masterKey: Buffer.alloc(32, 9),
    executors,
    resourceProbe: probe,
    processTable: procs,
    graceMs: 1000,
    sseTimers: undefined,
  });
}

function seed(s: RunningServer, clock: FakeClock, ids: SequentialIdGen, slug = 'shop') {
  const repo = { db: s.db.db, clock, ids };
  const project = createProject(repo, {
    slug,
    ticketPrefix: slug.toUpperCase(),
    name: slug,
    stack: 'node',
    folderPath: `/work/${slug}`,
    status: 'active',
    createdVia: 'onboarding',
  });
  const mk = (title: string) => {
    const ticket = createTicket(repo, {
      projectId: project.id,
      type: 'issue',
      title,
      origin: 'admin',
    });
    updateTicket(repo, ticket.id, { status: 'analyzing' });
    const job = enqueueJob(repo, {
      projectId: project.id,
      ticketId: ticket.id,
      kind: 'analyze',
      resource: 'ai',
      persona: 'requirements_analyst',
    });
    return { ticket, job };
  };
  return { repo, project, mk };
}

/** 실행 중이던 상태(작업 running + run running)를 남긴 채 정리 없이 닫는다 = SIGKILL 상당 */
async function crashWhileRunning(
  s: RunningServer,
  ids: { projectId: string; ticketId: string; jobId: string; runId: string; pid: number },
) {
  const sq = s.db.sqlite;
  sq.prepare("UPDATE jobs SET state='running' WHERE id=?").run(ids.jobId);
  sq.prepare(
    `INSERT INTO ai_sessions (id, project_id, ticket_id, cwd, persona, created_at, last_used_at)
     VALUES (?, ?, ?, '/w', 'requirements_analyst', 1, 1)`,
  ).run(`sess-${ids.runId}`, ids.projectId, ids.ticketId);
  sq.prepare(
    `INSERT INTO runs (id, job_id, project_id, ticket_id, session_id, attempt_no, persona,
       config_json, input_json, log_dir, started_at, pid, pgid, proc_start_ticks)
     VALUES (?, ?, ?, ?, ?, 1, 'requirements_analyst', '{}', '{}', '/l', 1, ?, ?, 777)`,
  ).run(ids.runId, ids.jobId, ids.projectId, ids.ticketId, `sess-${ids.runId}`, ids.pid, ids.pid);
  s.db.close = () => {};
  await s.stop();
}

describe('RT-1 강제 종료 복구 (지점당 3회) [FR-ENG-1~15]', () => {
  it.each([1, 2, 3])(
    '구현·계획 run 중 SIGKILL %i회차: 중복 run·작업 0건, 미완료 작업 재개',
    async (round) => {
      const clock = new FakeClock();
      const ids = new SequentialIdGen();
      const env = makeEnv();
      const first = await boot(env, clock, ids, {});
      const { repo, project, mk } = seed(first, clock, ids);
      const { ticket, job } = mk(`중단 ${round}`);
      await crashWhileRunning(first, {
        projectId: project.id,
        ticketId: ticket.id,
        jobId: job.id,
        runId: `rt1-${round}`,
        pid: 5000 + round,
      });
      void repo;
      const procs = new FakeProcessTable();
      procs.add(5000 + round, 5000 + round, 777);
      const ex = new ManualExecutor();
      const second = await boot(env, clock, ids, { analyze: ex }, procs);
      const repo2 = { db: second.db.db, clock, ids };
      expect(procs.groupAlive(5000 + round)).toBe(false);
      expect(getRun(repo2, `rt1-${round}`)).toMatchObject({ status: 'interrupted' });
      // 같은 작업이 한 번만 다시 시작되고(중복 0건), 작업 행도 1건이다
      expect(ex.started.map((c) => c.job.id)).toEqual([job.id]);
      expect(listJobsByTicket(repo2, ticket.id)).toHaveLength(1);
      expect(listRunningRuns(repo2)).toEqual([]);
      expect(getJob(repo2, job.id)).toMatchObject({ state: 'running', retryCount: 0 });
      second.db.close = () => {};
      const stopping = second.stop();
      await tick();
      clock.advance(2_000);
      await stopping;
      second.db.sqlite.close();
    },
  );
});

describe('RT-2 정상 종료 (SIGTERM) [FR-ENG-1~15]', () => {
  it('run 2개 실행 중 정상 종료: 30초 이내에 끝나고 재시도 횟수는 그대로다', async () => {
    const clock = new FakeClock();
    const ids = new SequentialIdGen();
    const executors: ExecutorMap = {
      analyze: {
        execute: (ctx) =>
          new Promise<JobResult>((resolve) =>
            ctx.signal.addEventListener('abort', () =>
              resolve({ status: 'interrupted', reason: 'server' }),
            ),
          ),
      },
    };
    const s = await boot(makeEnv(), clock, ids, executors);
    const { repo, mk } = seed(s, clock, ids);
    const a = mk('A');
    const b = seed(s, clock, ids, 'other').mk('B');
    for (let i = 0; i < 4; i += 1) {
      clock.advance(5_000);
      await tick();
    }
    expect(getJob(repo, a.job.id)?.state).toBe('running');
    expect(getJob(repo, b.job.id)?.state).toBe('running');
    const before = clock.now();
    s.db.close = () => {};
    await s.stop('test');
    expect(clock.now() - before).toBeLessThanOrEqual(30_000);
    for (const j of [a.job, b.job]) {
      expect(getJob(repo, j.id)).toMatchObject({ state: 'queued', queueRank: 0, retryCount: 0 });
    }
    s.db.sqlite.close();
  });
});

async function stopWithGrace(s: RunningServer, clock: FakeClock): Promise<void> {
  s.db.close = () => {};
  const stopping = s.stop();
  await tick();
  clock.advance(2_000);
  await stopping;
}

describe('RT-3 연속 중단 [FR-ENG-1~15]', () => {
  it('같은 작업을 3회 중단하면 action/interrupted로 멈추고 4번째 자동 run은 없다', async () => {
    const clock = new FakeClock();
    const ids = new SequentialIdGen();
    const env = makeEnv();
    const exs: ManualExecutor[] = [];
    let s = await boot(env, clock, ids, {});
    const { mk } = seed(s, clock, ids);
    const { ticket, job } = mk('연속');
    s.db.close = () => {};
    await s.stop();
    // 1·2회 중단: 실행 중에 정상 종료(유예 초과), 3회째: 실행 중 상태로 강제 종료
    for (let round = 1; round <= 2; round += 1) {
      const ex = new ManualExecutor();
      exs.push(ex);
      s = await boot(env, clock, ids, { analyze: ex });
      expect(getJob({ db: s.db.db, clock, ids }, job.id)?.state).toBe('running');
      await stopWithGrace(s, clock);
      expect(getJob({ db: s.db.db, clock, ids }, job.id)).toMatchObject({ interruptCount: round });
      if (round === 2)
        s.db.sqlite.prepare("UPDATE jobs SET state='running' WHERE id=?").run(job.id);
      s.db.sqlite.close();
    }
    const ex3 = new ManualExecutor();
    s = await boot(env, clock, ids, { analyze: ex3 });
    const repo = { db: s.db.db, clock, ids };
    expect(getJob(repo, job.id)).toMatchObject({ state: 'waiting', waitReason: 'action' });
    expect(getTicket(repo, ticket.id)).toMatchObject({
      waitingFor: 'action',
      holdReason: 'interrupted',
    });
    expect(ex3.started).toEqual([]); // 4번째 자동 run 없음
    expect(listJobsByTicket(repo, ticket.id)).toHaveLength(1);
    await s.stop();
  });
});
