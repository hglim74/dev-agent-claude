import { describe, expect, it } from 'vitest';
import { getJob, getRun, listRunningRunsOfJob, type JobRow } from '../db/repos/index.js';
import {
  ManualExecutor,
  fakeProc,
  makeKit,
  nullLog,
  tick,
  type Kit,
} from '../../test/harness/queue-kit.js';
import { JobRunner, type JobResult, type RunnerHooks } from './job-runner.js';

async function setup(hooks: RunnerHooks = {}) {
  const k = await makeKit();
  const ex = new ManualExecutor();
  const runner = new JobRunner({
    repo: k.repo,
    clock: k.clock,
    log: nullLog,
    hooks,
    graceMs: 20_000,
  });
  runner.register('implement', ex);
  runner.register('merge', {
    execute: () => Promise.reject(new Error('boom')),
  });
  return { k, ex, runner };
}

function start(k: Kit, runner: JobRunner, over: Partial<JobRow> = {}, withRun = false) {
  const p = k.project();
  const j = k.job(k.ticket(p.id));
  if (over.interruptCount) {
    k.h.sqlite
      .prepare('UPDATE jobs SET interrupt_count=? WHERE id=?')
      .run(over.interruptCount, j.id);
  }
  const { job, run } = k.running(j, withRun);
  const done = runner.start(job);
  return { job, run, done };
}

describe('JobRunner 결과 반영 (08 2.4절)', () => {
  const cases: [string, JobResult, (j: JobRow) => void][] = [
    ['succeeded', { status: 'succeeded' }, (j) => expect(j.state).toBe('succeeded')],
    [
      'failed(재시도 남음)',
      { status: 'failed', retriesLeft: true },
      (j) => {
        expect(j.state).toBe('queued');
        expect(j.retryCount).toBe(1);
        expect(j.queueRank).toBe(1);
      },
    ],
    [
      'failed(소진)',
      { status: 'failed', retriesLeft: false },
      (j) => expect(j.state).toBe('failed'),
    ],
    [
      'waiting(한도)',
      { status: 'waiting', reason: 'limit', notBeforeAt: 5000 },
      (j) => {
        expect(j.state).toBe('waiting');
        expect(j.waitReason).toBe('limit');
        expect(j.notBeforeAt).toBe(5000);
      },
    ],
    [
      'waiting(답변, 시각 없음)',
      { status: 'waiting', reason: 'answer' },
      (j) => expect(j.notBeforeAt).toBeNull(),
    ],
    ['canceled', { status: 'canceled' }, (j) => expect(j.state).toBe('canceled')],
    [
      'interrupted(취소)',
      { status: 'interrupted', reason: 'cancel' },
      (j) => expect(j.state).toBe('canceled'),
    ],
    [
      'interrupted(중지)',
      { status: 'interrupted', reason: 'stop' },
      (j) => {
        expect(j.state).toBe('waiting');
        expect(j.waitReason).toBe('action');
      },
    ],
    [
      'interrupted(자원, 일시정지 기록 없음)',
      { status: 'interrupted', reason: 'resource' },
      (j) => expect(j.waitReason).toBe('action'),
    ],
  ];

  for (const [name, result, check] of cases) {
    it(`${name}`, async () => {
      const ended: [JobRow, JobResult][] = [];
      const { k, ex, runner } = await setup({ onJobEnded: (j, r) => ended.push([j, r]) });
      const { job, done } = start(k, runner);
      ex.finish(job.id, result);
      await done;
      check(getJob(k.repo, job.id)!);
      expect(ended).toHaveLength(1);
      expect(ended[0]![1]).toEqual(result);
      expect(runner.activeCount).toBe(0);
    });
  }

  it('정상 종료 외의 결과는 연속 중단 횟수를 0으로 되돌리고, interrupted는 그대로 둔다', async () => {
    const { k, ex, runner } = await setup();
    const a = start(k, runner, { interruptCount: 2 });
    ex.finish(a.job.id, { status: 'succeeded' });
    await a.done;
    expect(getJob(k.repo, a.job.id)?.interruptCount).toBe(0);
    const b = start(k, runner, { interruptCount: 2 });
    ex.finish(b.job.id, { status: 'interrupted', reason: 'stop' });
    await b.done;
    expect(getJob(k.repo, b.job.id)?.interruptCount).toBe(2);
  });

  it('작업이 이미 running이 아니면(다른 트랜잭션이 처리) 결과를 덮어쓰지 않는다', async () => {
    const ended: JobResult[] = [];
    const { k, ex, runner } = await setup({ onJobEnded: (_j, r) => ended.push(r) });
    const { job, done } = start(k, runner);
    k.h.sqlite.prepare("UPDATE jobs SET state='canceled', finished_at=1 WHERE id=?").run(job.id);
    ex.finish(job.id, { status: 'succeeded' });
    await done;
    expect(getJob(k.repo, job.id)?.state).toBe('canceled');
    expect(ended).toEqual([]);
  });

  it('실행기가 예외를 던지면 실패(재시도 없음)로 기록하고 계속 동작한다', async () => {
    const { k, runner } = await setup();
    const p = k.project();
    const j = k.job(k.ticket(p.id), { kind: 'merge', resource: 'other' });
    const { job } = k.running(j, false);
    await runner.start(job);
    expect(getJob(k.repo, job.id)?.state).toBe('failed');
  });

  it('종료 후처리 훅의 예외는 삼킨다', async () => {
    const { k, ex, runner } = await setup({
      onJobEnded: () => {
        throw new Error('x');
      },
      onSettled: () => {
        throw new Error('y');
      },
    });
    const { job, done } = start(k, runner);
    ex.finish(job.id, { status: 'succeeded' });
    await done;
    expect(getJob(k.repo, job.id)?.state).toBe('succeeded');
  });

  it('canRun·start: 실행기 없는 종류는 시작하지 않고, 같은 작업을 두 번 시작해도 하나만 돈다', async () => {
    const { k, ex, runner } = await setup();
    expect(runner.canRun('implement')).toBe(true);
    expect(runner.canRun('deploy')).toBe(false);
    const p = k.project();
    const j = k.job(k.ticket(p.id), { kind: 'deploy', resource: 'other' });
    await runner.start(k.running(j, false).job);
    expect(runner.activeCount).toBe(0);
    const s = start(k, runner);
    const again = runner.start(s.job);
    expect(runner.isActive(s.job.id)).toBe(true);
    expect(ex.started).toHaveLength(1);
    ex.finish(s.job.id, { status: 'succeeded' });
    await Promise.all([s.done, again]);
    expect(runner.isActive(s.job.id)).toBe(false);
  });
});

describe('JobRunner 실행 환경 오류 (08 7.4절)', () => {
  it('interrupted(environment): run을 environment로, 작업을 queued·rank 0으로, 재시도 횟수는 그대로', async () => {
    const seen: unknown[] = [];
    const ended: unknown[] = [];
    const { k, ex, runner } = await setup({
      onEnvironmentInterrupted: (j, info) => seen.push([j.id, info]),
      onJobEnded: (j) => ended.push(j.id),
    });
    const { job, run, done } = start(k, runner, {}, true);
    ex.finish(job.id, { status: 'interrupted', reason: 'environment', detail: '인증 실패' });
    await done;
    expect(getJob(k.repo, job.id)).toMatchObject({
      state: 'queued',
      queueRank: 0,
      interruptCount: 1,
      retryCount: 0,
    });
    expect(getRun(k.repo, run!.id)).toMatchObject({
      status: 'interrupted',
      interruptReason: 'environment',
    });
    expect(seen).toEqual([[job.id, { consecutive: 1, stopped: false, reason: '인증 실패' }]]);
    expect(ended).toEqual([]);
  });

  it('연속 3회째면 waiting(action)으로 멈춘다', async () => {
    const seen: unknown[] = [];
    const { k, ex, runner } = await setup({ onEnvironmentInterrupted: (_j, i) => seen.push(i) });
    const { job, done } = start(k, runner, { interruptCount: 2 });
    ex.finish(job.id, { status: 'interrupted', reason: 'environment' });
    await done;
    expect(getJob(k.repo, job.id)).toMatchObject({
      state: 'waiting',
      waitReason: 'action',
      interruptCount: 3,
    });
    expect(seen).toEqual([{ consecutive: 3, stopped: true, reason: 'AI 실행 환경 오류' }]);
  });
});

describe('JobRunner 서버 중단', () => {
  it('interrupted(server): run을 중단됨으로, 작업을 queued·rank 0으로, 재시도 횟수는 그대로', async () => {
    const seen: unknown[] = [];
    const { k, ex, runner } = await setup({
      onServerInterrupted: (j, info) => seen.push([j.id, info]),
    });
    const { job, run, done } = start(k, runner, {}, true);
    ex.finish(job.id, { status: 'interrupted', reason: 'server' });
    await done;
    const after = getJob(k.repo, job.id)!;
    expect(after).toMatchObject({
      state: 'queued',
      queueRank: 0,
      interruptCount: 1,
      retryCount: 0,
    });
    expect(getRun(k.repo, run!.id)).toMatchObject({
      status: 'interrupted',
      interruptReason: 'server',
    });
    expect(seen).toEqual([[job.id, { consecutive: 1, stopped: false }]]);
  });

  it('연속 3회째면 waiting(action)으로 멈춘다', async () => {
    const seen: unknown[] = [];
    const { k, ex, runner } = await setup({ onServerInterrupted: (_j, i) => seen.push(i) });
    const { job, done } = start(k, runner, { interruptCount: 2 });
    ex.finish(job.id, { status: 'interrupted', reason: 'server' });
    await done;
    expect(getJob(k.repo, job.id)).toMatchObject({
      state: 'waiting',
      waitReason: 'action',
      interruptCount: 3,
    });
    expect(seen).toEqual([{ consecutive: 3, stopped: true }]);
  });

  it('서버 중단 후처리 훅이 던져도 작업 상태는 유지된다', async () => {
    const { k, ex, runner } = await setup({
      onServerInterrupted: () => {
        throw new Error('x');
      },
    });
    const { job, done } = start(k, runner);
    ex.finish(job.id, { status: 'interrupted', reason: 'server' });
    await done;
    expect(getJob(k.repo, job.id)?.state).toBe('queued');
  });

  it('signalAll(SIGTERM)은 실행기에 server 중단을 알리고 프로세스 그룹에 신호를 보낸다', async () => {
    const { k, ex, runner } = await setup();
    const { job, done } = start(k, runner);
    const killed: string[] = [];
    const ctx = ex.ctxOf(job.id);
    const proc = fakeProc(42, killed);
    ctx.registerProcess(proc);
    expect(runner.activeCount).toBe(1);
    let idle = false;
    void runner.whenIdle().then(() => (idle = true));
    runner.signalAll('SIGTERM');
    expect(ctx.signal.aborted).toBe(true);
    expect(ctx.abortKind()).toBe('server');
    expect(killed).toEqual(['42:SIGTERM']);
    runner.signalAll('SIGKILL');
    expect(killed).toEqual(['42:SIGTERM', '42:SIGKILL']);
    ctx.unregisterProcess(proc);
    runner.signalAll('SIGKILL');
    expect(killed).toHaveLength(2);
    await tick();
    expect(idle).toBe(false);
    ex.finish(job.id, { status: 'interrupted', reason: 'server' });
    await done;
    await tick();
    expect(idle).toBe(true);
    await runner.whenIdle();
  });

  it('recordInterrupted: 끝나지 않은 작업을 서버 중단으로 기록하고, 뒤늦은 결과는 무시한다', async () => {
    const { k, ex, runner } = await setup();
    const { job, run, done } = start(k, runner, {}, true);
    await runner.recordInterrupted();
    expect(getJob(k.repo, job.id)).toMatchObject({ state: 'queued', queueRank: 0 });
    expect(getRun(k.repo, run!.id)?.status).toBe('interrupted');
    ex.finish(job.id, { status: 'succeeded' });
    await done;
    expect(getJob(k.repo, job.id)?.state).toBe('queued');
  });

  it('recordInterrupted 중 오류가 나도 다른 작업 기록을 계속한다', async () => {
    const { k, runner } = await setup();
    start(k, runner);
    k.h.sqlite.exec('DROP TRIGGER IF EXISTS x');
    k.h.close();
    await expect(runner.recordInterrupted()).resolves.toBeUndefined();
  });
});

describe('JobRunner 중지·취소', () => {
  it('stop: 이유는 DB로 판단하고 SIGTERM 뒤 유예가 지나면 SIGKILL', async () => {
    const { k, ex, runner } = await setup();
    const { job, done } = start(k, runner);
    const ctx = ex.ctxOf(job.id);
    const killed: string[] = [];
    ctx.registerProcess(fakeProc(7, killed));
    expect(runner.stop('nope')).toBe(false);
    expect(runner.stop(job.id)).toBe(true);
    expect(ctx.abortKind()).toBe('stop');
    expect(killed).toEqual(['7:SIGTERM']);
    expect(runner.stop(job.id)).toBe(true); // 두 번째 호출은 같은 이유를 유지
    expect(ctx.abortKind()).toBe('stop');
    k.clock.advance(19_999);
    expect(killed).toHaveLength(2);
    k.clock.advance(1);
    expect(killed.filter((x) => x.endsWith('SIGKILL'))).toEqual(['7:SIGKILL']);
    ex.finish(job.id, { status: 'interrupted', reason: 'stop' });
    await done;
    expect(k.clock.pendingTimers).toBe(0);
  });

  it('이미 canceled인 작업의 stop은 cancel로 본다. 명시한 이유가 우선한다', async () => {
    const { k, ex, runner } = await setup();
    const a = start(k, runner);
    k.h.sqlite.prepare("UPDATE jobs SET state='canceled' WHERE id=?").run(a.job.id);
    runner.stop(a.job.id);
    expect(ex.ctxOf(a.job.id).abortKind()).toBe('cancel');
    const b = start(k, runner);
    runner.stop(b.job.id, 'cancel');
    expect(ex.ctxOf(b.job.id).abortKind()).toBe('cancel');
  });

  it('중단 요청 뒤에 뜬 프로세스는 곧바로 종료하고, 신호 실패는 삼킨다', async () => {
    const { k, ex, runner } = await setup();
    const { job } = start(k, runner);
    const ctx = ex.ctxOf(job.id);
    runner.stop(job.id, 'stop');
    const killed: string[] = [];
    ctx.registerProcess(fakeProc(9, killed));
    expect(killed).toEqual(['9:SIGTERM']);
    ctx.registerProcess({
      pid: 1,
      pgid: 1,
      kill: () => {
        throw new Error('ESRCH');
      },
    });
    runner.signalAll('SIGKILL');
  });

  it('run에 PID를 기록한다(기동 복구가 읽는다)', async () => {
    const { k, ex, runner } = await setup();
    const { job, run } = start(k, runner, {}, true);
    ex.ctxOf(job.id).registerProcess({ ...fakeProc(77), startTicks: 555, runId: run!.id });
    expect(getRun(k.repo, run!.id)).toMatchObject({ pid: 77, pgid: 77, procStartTicks: 555 });
    ex.ctxOf(job.id).registerProcess({ ...fakeProc(78), runId: run!.id });
    expect(getRun(k.repo, run!.id)?.procStartTicks).toBeNull();
    expect(listRunningRunsOfJob(k.repo, job.id)).toHaveLength(1);
  });

  it('빌드 슬롯 획득 함수를 실행기에 넘긴다(기본은 즉시 통과)', async () => {
    const { k, ex, runner } = await setup();
    const { job } = start(k, runner);
    const release = await ex.ctxOf(job.id).acquireBuildSlot();
    expect(typeof release).toBe('function');
    release();
    const calls: string[] = [];
    const r2 = new JobRunner({
      repo: k.repo,
      clock: k.clock,
      log: nullLog,
      acquireBuildSlot: async (o) => {
        calls.push(o);
        return () => {};
      },
    });
    const ex2 = new ManualExecutor();
    r2.register('implement', ex2);
    const p = k.project();
    const j = k.running(k.job(k.ticket(p.id)), false).job;
    void r2.start(j);
    await ex2.ctxOf(j.id).acquireBuildSlot();
    expect(calls).toEqual([j.id]);
  });
});
