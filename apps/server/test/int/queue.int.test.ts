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
  listComments,
  listJobsByTicket,
  listRunningRuns,
  openLimitEvent,
  getOpenLimitEvent,
  updateTicket,
} from '../../src/db/repos/index.js';
import type { ExecutorMap, JobContext, JobResult } from '../../src/engine/job-runner.js';
import type { ResourceReading } from '../../src/resources/probe-linux.js';
import { startServer, type RunningServer } from '../../src/main.js';
import { getTestRoot } from '../harness/test-root.js';
import { ManualExecutor, tick } from '../harness/queue-kit.js';

// Step 15: 작업 큐·스케줄러와 기동 복구를 서버 기동 순서(복구 → listen → 배정 시작)로 확인한다.
// TS-RST 일부: 중단된 run 복구, 3회 연속 중단.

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

function seed(s: RunningServer, clock: FakeClock, ids: SequentialIdGen) {
  const repo = { db: s.db.db, clock, ids };
  const project = createProject(repo, {
    slug: 'shop',
    ticketPrefix: 'SHOP',
    name: 'Shop',
    stack: 'node',
    folderPath: '/work/shop',
    status: 'active',
    createdVia: 'onboarding',
  });
  const ticket = createTicket(repo, {
    projectId: project.id,
    type: 'issue',
    title: '버그',
    origin: 'admin',
  });
  updateTicket(repo, ticket.id, { status: 'analyzing' });
  return { repo, project, ticket };
}

describe('큐·스케줄러 (서버 기동) [FR-ENG·FR-SCH-1~3·6~12]', () => {
  it('등록된 작업을 5초 안에 배정해 실행기로 넘기고, 끝나면 반영한다', async () => {
    const clock = new FakeClock();
    const ids = new SequentialIdGen();
    const ex = new ManualExecutor();
    const s = await boot(makeEnv(), clock, ids, { analyze: ex });
    const { repo, ticket, project } = seed(s, clock, ids);
    const job = enqueueJob(repo, {
      projectId: project.id,
      ticketId: ticket.id,
      kind: 'analyze',
      resource: 'ai',
      persona: 'requirements_analyst',
    });
    clock.advance(5_000);
    expect(getJob(repo, job.id)?.state).toBe('running');
    ex.finish(job.id, { status: 'succeeded' } satisfies JobResult);
    await tick();
    expect(getJob(repo, job.id)?.state).toBe('succeeded');
    await s.stop();
  });

  it('티켓 갱신 이벤트가 나면 5초를 기다리지 않고 배정한다', async () => {
    const clock = new FakeClock();
    const ids = new SequentialIdGen();
    const ex = new ManualExecutor();
    const s = await boot(makeEnv(), clock, ids, { analyze: ex });
    const { repo, ticket, project } = seed(s, clock, ids);
    const job = enqueueJob(repo, {
      projectId: project.id,
      ticketId: ticket.id,
      kind: 'analyze',
      resource: 'ai',
      persona: 'requirements_analyst',
    });
    s.bus.publish({ type: 'ticket.updated', ticketId: ticket.id });
    await tick();
    expect(getJob(repo, job.id)?.state).toBe('running');
    // job.stop_requested가 오면 실행 중 작업에 중단을 알린다
    s.bus.publish({ type: 'job.stop_requested', ticketId: ticket.id, data: { jobId: job.id } });
    expect(ex.ctxOf(job.id).abortKind()).toBe('stop');
    s.bus.publish({ type: 'job.stop_requested', data: {} });
    ex.finish(job.id, { status: 'interrupted', reason: 'stop' });
    await tick();
    expect(getJob(repo, job.id)).toMatchObject({ state: 'waiting', waitReason: 'action' });
    await s.stop();
  });
});

describe('자원 일시정지·재개 (TS-RES, 서버 기동) [FR-ENG·FR-SCH-1~3·6~12]', () => {
  it('메모리 부족이 15초 지속되면 1개를 정지하고(waitingFor=resource, 시스템 코멘트), 회복되면 재시도 횟수 없이 재개한다', async () => {
    const clock = new FakeClock();
    const ids = new SequentialIdGen();
    let mem = 8;
    const probe = {
      read: () =>
        Promise.resolve({
          memoryGiB: mem,
          load: 0.1,
          loadAvg1: 1.2,
          cpuCount: 12,
          diskFreeGb: 100,
          failed: [],
        }),
    };
    const ex = new ManualExecutor();
    const executor = {
      execute: (ctx: JobContext): Promise<JobResult> =>
        new Promise((resolve) => {
          ex.started.push(ctx);
          ctx.signal.addEventListener('abort', () =>
            resolve({
              status: 'interrupted',
              reason: ctx.abortKind() === 'resource' ? 'resource' : 'stop',
            }),
          );
        }),
    };
    const s = await boot(
      makeEnv(),
      clock,
      ids,
      { analyze: executor },
      new FakeProcessTable(),
      probe,
    );
    const { repo, ticket, project } = seed(s, clock, ids);
    const second = createTicket(repo, {
      projectId: project.id,
      type: 'issue',
      title: '버그2',
      origin: 'admin',
    });
    updateTicket(repo, second.id, { status: 'analyzing' });
    const mk = (t: { id: string }) =>
      enqueueJob(repo, {
        projectId: project.id,
        ticketId: t.id,
        kind: 'analyze',
        resource: 'ai',
        persona: 'requirements_analyst',
      });
    const j1 = mk(ticket);
    const j2 = mk(second);
    const step = async (): Promise<void> => {
      clock.advance(5_000);
      for (let i = 0; i < 5; i++) await tick();
    };
    await step();
    await step();
    expect(getJob(repo, j1.id)?.state).toBe('running');
    expect(getJob(repo, j2.id)?.state).toBe('running');

    mem = 1.2;
    await step();
    await step();
    await step();
    const paused = [getJob(repo, j1.id)!, getJob(repo, j2.id)!].filter(
      (j) => j.state === 'waiting',
    );
    expect(paused).toHaveLength(1);
    const pj = paused[0]!;
    expect(pj).toMatchObject({ waitReason: 'resource', pauseCause: 'memory', retryCount: 0 });
    const pt = getTicket(repo, pj.ticketId)!;
    expect(pt.waitingFor).toBe('resource');
    expect(pt.status).toBe('analyzing');
    expect(
      listComments(repo, pt.id).some((c) =>
        c.body.startsWith('자원 일시정지: 가용 메모리 1.2GiB(기준 1.5GiB)'),
      ),
    ).toBe(true);

    mem = 8;
    for (let i = 0; i < 40 && getTicket(repo, pt.id)?.waitingFor === 'resource'; i++) await step();
    expect(getTicket(repo, pt.id)?.waitingFor).toBe('none');
    expect(
      listComments(repo, pt.id).some((c) => c.body.startsWith('자원 회복으로 재개합니다')),
    ).toBe(true);
    for (let i = 0; i < 4; i++) await step();
    expect(getJob(repo, pj.id)).toMatchObject({ state: 'running', retryCount: 0 });
    await s.stop();
  });
});

describe('기동 복구 (TS-RST 일부) [FR-ENG·FR-SCH-1~3·6~12]', () => {
  it('서버가 죽어 running으로 남은 run을 중단됨으로 돌리고 작업을 맨 앞으로 다시 배정한다', async () => {
    const clock = new FakeClock();
    const ids = new SequentialIdGen();
    const env = makeEnv();
    const first = await boot(env, clock, ids, {});
    const { repo, ticket, project } = seed(first, clock, ids);
    const job = enqueueJob(repo, {
      projectId: project.id,
      ticketId: ticket.id,
      kind: 'analyze',
      resource: 'ai',
      persona: 'requirements_analyst',
    });
    // 실행 중이던 상태를 만든 채(작업·run) 정리 없이 닫는다 = 비정상 종료
    first.db.sqlite.prepare("UPDATE jobs SET state='running' WHERE id=?").run(job.id);
    first.db.sqlite
      .prepare(
        `INSERT INTO ai_sessions (id, project_id, ticket_id, cwd, persona, created_at, last_used_at)
         VALUES ('sess1', ?, ?, '/w', 'requirements_analyst', 1, 1)`,
      )
      .run(project.id, ticket.id);
    first.db.sqlite
      .prepare(
        `INSERT INTO runs (id, job_id, project_id, ticket_id, session_id, attempt_no, persona,
           config_json, input_json, log_dir, started_at, pid, pgid, proc_start_ticks)
         VALUES ('run1', ?, ?, ?, 'sess1', 1, 'requirements_analyst', '{}', '{}', '/l', 1, 4242, 4242, 777)`,
      )
      .run(job.id, project.id, ticket.id);
    first.db.close = () => {};
    await first.stop();

    const procs = new FakeProcessTable();
    procs.add(4242, 4242, 777);
    const ex = new ManualExecutor();
    const second = await boot(env, clock, ids, { analyze: ex }, procs);
    const repo2 = { db: second.db.db, clock, ids };
    expect(procs.groupAlive(4242)).toBe(false);
    expect(getRun(repo2, 'run1')).toMatchObject({
      status: 'interrupted',
      interruptReason: 'server',
    });
    expect(getJob(repo2, job.id)).toMatchObject({ retryCount: 0, interruptCount: 1 });
    // 복구가 끝난 뒤 배정이 시작되어 같은 작업이 다시 실행된다
    expect(getJob(repo2, job.id)?.state).toBe('running');
    expect(listComments(repo2, ticket.id).some((c) => c.body.includes('서버가 중단'))).toBe(true);
    expect(listRunningRuns(repo2)).toEqual([]);
    expect(getTicket(repo2, ticket.id)?.waitingFor).toBe('none');
    second.db.close = () => {};
    const stopping = second.stop();
    await tick();
    clock.advance(2_000); // 실행기가 응답하지 않으므로 유예가 지나 SIGKILL 경로로 끝난다
    await stopping;
    expect(getJob(repo2, job.id)).toMatchObject({
      state: 'queued',
      queueRank: 0,
      interruptCount: 2,
    });
    second.db.sqlite.close();
  });

  it('연속 3회 중단되면 자동 재개를 멈추고 티켓이 action/interrupted로 바뀐다', async () => {
    const clock = new FakeClock();
    const ids = new SequentialIdGen();
    const env = makeEnv();
    const first = await boot(env, clock, ids, {});
    const { repo, ticket, project } = seed(first, clock, ids);
    const job = enqueueJob(repo, {
      projectId: project.id,
      ticketId: ticket.id,
      kind: 'analyze',
      resource: 'ai',
      persona: 'requirements_analyst',
    });
    first.db.sqlite
      .prepare("UPDATE jobs SET state='running', interrupt_count=2 WHERE id=?")
      .run(job.id);
    first.db.close = () => {};
    await first.stop();
    const ex = new ManualExecutor();
    const second = await boot(env, clock, ids, { analyze: ex });
    const repo2 = { db: second.db.db, clock, ids };
    expect(getJob(repo2, job.id)).toMatchObject({ state: 'waiting', waitReason: 'action' });
    expect(getTicket(repo2, ticket.id)).toMatchObject({
      waitingFor: 'action',
      holdReason: 'interrupted',
    });
    expect(ex.started).toEqual([]);
    expect(listJobsByTicket(repo2, ticket.id)).toHaveLength(1);
    await second.stop();
  });

  it('우아한 종료: 실행 중 작업에 중단을 알리고 queue_rank 0으로 저장한다', async () => {
    const clock = new FakeClock();
    const ids = new SequentialIdGen();
    const executors: ExecutorMap = {
      analyze: {
        execute: (ctx) =>
          new Promise((resolve) =>
            ctx.signal.addEventListener('abort', () =>
              resolve({
                status: 'interrupted',
                reason: ctx.abortKind() === 'server' ? 'server' : 'stop',
              }),
            ),
          ),
      },
    };
    const s = await boot(makeEnv(), clock, ids, executors);
    const { repo, ticket, project } = seed(s, clock, ids);
    const job = enqueueJob(repo, {
      projectId: project.id,
      ticketId: ticket.id,
      kind: 'analyze',
      resource: 'ai',
      persona: 'requirements_analyst',
    });
    clock.advance(5_000);
    expect(getJob(repo, job.id)?.state).toBe('running');
    s.db.close = () => {}; // 종료 뒤 DB를 읽기 위해 닫기를 막는다
    await s.stop('test');
    expect(getJob(repo, job.id)).toMatchObject({
      state: 'queued',
      queueRank: 0,
      interruptCount: 1,
      retryCount: 0,
    });
    expect(listComments(repo, ticket.id).some((c) => c.body.includes('서버가 중단'))).toBe(true);
    s.db.sqlite.close();
  });

  it('해제 시각이 지난 한도 사건은 기동 때 닫고, 한도 대기 티켓·작업을 다시 대기열로 올린다', async () => {
    const clock = new FakeClock();
    const ids = new SequentialIdGen();
    const env = makeEnv();
    const first = await boot(env, clock, ids, {});
    const { repo, ticket, project } = seed(first, clock, ids);
    const waitingTicket = ticket;
    updateTicket(repo, waitingTicket.id, { waitingFor: 'limit', waitingSinceAt: clock.now() });
    const job = enqueueJob(repo, {
      projectId: project.id,
      ticketId: waitingTicket.id,
      kind: 'analyze',
      resource: 'ai',
      persona: 'requirements_analyst',
    });
    first.db.sqlite
      .prepare("UPDATE jobs SET state='waiting', wait_reason='limit' WHERE id=?")
      .run(job.id);
    // 티켓이 한도 대기가 아닌데 작업만 한도 대기인 경우(직접 재개)
    const other = createTicket(repo, {
      projectId: project.id,
      type: 'issue',
      title: '다른 버그',
      origin: 'admin',
    });
    updateTicket(repo, other.id, { status: 'analyzing' });
    const job2 = enqueueJob(repo, {
      projectId: project.id,
      ticketId: other.id,
      kind: 'analyze',
      resource: 'ai',
      persona: 'requirements_analyst',
    });
    first.db.sqlite
      .prepare("UPDATE jobs SET state='waiting', wait_reason='limit' WHERE id=?")
      .run(job2.id);
    openLimitEvent(repo, { resumeAt: clock.now() + 1_000 });
    first.db.close = () => {};
    await first.stop();
    clock.advance(2_000);
    const second = await boot(env, clock, ids, {});
    const repo2 = { db: second.db.db, clock, ids };
    expect(getOpenLimitEvent(repo2)).toBeUndefined();
    expect(getTicket(repo2, ticket.id)?.waitingFor).toBe('none');
    expect(getJob(repo2, job.id)?.state).toBe('queued');
    expect(getJob(repo2, job2.id)?.state).toBe('queued');
    await second.stop();
  });
});
