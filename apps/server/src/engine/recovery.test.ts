import { describe, expect, it } from 'vitest';
import { FakeProcessTable } from '../adapters/host/process-table.js';
import {
  getJob,
  getRun,
  listServerStateByPrefix,
  listCommandRuns,
  openLimitEvent,
  getOpenLimitEvent,
  recordRunProcess,
  startCommandRun,
  type JobRow,
} from '../db/repos/index.js';
import { AutoClock, makeKit, nullLog } from '../../test/harness/queue-kit.js';
import { FakeClock } from '../adapters/host/clock.js';
import { RecoveryError, recoverOnStartup, type RecoveryHooks } from './recovery.js';

async function scene() {
  const clock = new AutoClock();
  const k = await makeKit(clock);
  const procs = new FakeProcessTable();
  const p = k.project();
  const run = (hooks: RecoveryHooks = {}, graceMs = 1000) =>
    recoverOnStartup({ repo: k.repo, clock, log: nullLog, procs, hooks, graceMs, pollMs: 100 });
  const runningJob = (withRun = true) => {
    const j = k.job(k.ticket(p.id));
    return { ...k.running(j, withRun), id: j.id };
  };
  return { k, procs, p, run, clock, runningJob };
}

describe('기동 복구 (02 8.3절, 08 3.4절)', () => {
  it('running run을 중단됨으로 확정하고 작업을 queued·rank 0으로 되돌린다(재시도 횟수 미소모)', async () => {
    const { k, run, runningJob } = await scene();
    const { job, run: r } = runningJob();
    const seen: [string, unknown][] = [];
    const report = await run({ onServerInterrupted: (j, i) => seen.push([j.id, i]) });
    expect(getRun(k.repo, r!.id)).toMatchObject({
      status: 'interrupted',
      interruptReason: 'server',
    });
    expect(getJob(k.repo, job.id)).toMatchObject({
      state: 'queued',
      queueRank: 0,
      interruptCount: 1,
      retryCount: 0,
      portSlot: null,
    });
    expect(report).toMatchObject({ interruptedRuns: [r!.id], requeued: [job.id], stopped: [] });
    expect(seen).toEqual([[job.id, { consecutive: 1, stopped: false }]]);
  });

  it('run이 없는 running 작업(빌드·머지 등)도 대기열 맨 앞으로 돌린다', async () => {
    const { k, run, runningJob } = await scene();
    const { job } = runningJob(false);
    await run();
    expect(getJob(k.repo, job.id)).toMatchObject({ state: 'queued', queueRank: 0 });
  });

  it('연속 3회째 중단이면 자동 재개를 멈추고(waiting·action) 보고한다', async () => {
    const { k, run, runningJob } = await scene();
    const { job } = runningJob();
    k.h.sqlite.prepare('UPDATE jobs SET interrupt_count=2 WHERE id=?').run(job.id);
    const seen: unknown[] = [];
    const report = await run({ onServerInterrupted: (_j, i) => seen.push(i) });
    expect(getJob(k.repo, job.id)).toMatchObject({
      state: 'waiting',
      waitReason: 'action',
      interruptCount: 3,
    });
    expect(report.stopped).toEqual([job.id]);
    expect(seen).toEqual([{ consecutive: 3, stopped: true }]);
  });

  it('시작 시각이 일치하는 잔존 프로세스 그룹만 종료한다(SIGTERM)', async () => {
    const { k, procs, run, runningJob } = await scene();
    const a = runningJob();
    const b = runningJob();
    procs.add(500, 500, 9000);
    procs.add(600, 600, 7777); // PID가 재사용되어 시작 시각이 다르다
    recordRunProcess(k.repo, a.run!.id, { pid: 500, pgid: 500, procStartTicks: 9000 });
    recordRunProcess(k.repo, b.run!.id, { pid: 600, pgid: 600, procStartTicks: 1234 });
    const report = await run();
    expect(report.killedGroups).toEqual([500]);
    expect(procs.groupAlive(500)).toBe(false);
    expect(procs.groupAlive(600)).toBe(true);
    expect(procs.signals).toEqual([{ pgid: 500, signal: 'SIGTERM' }]);
  });

  it('이미 사라진 PID, 시작 시각을 모르는 기록, PID 없는 기록은 건드리지 않는다', async () => {
    const { k, procs, run, runningJob } = await scene();
    const gone = runningJob();
    const unknown = runningJob();
    runningJob();
    recordRunProcess(k.repo, gone.run!.id, { pid: 1, pgid: 700, procStartTicks: 5 });
    procs.add(800, 800, 5);
    recordRunProcess(k.repo, unknown.run!.id, { pid: 800, pgid: 800, procStartTicks: null });
    const report = await run();
    expect(report.killedGroups).toEqual([]);
    expect(procs.signals).toEqual([]);
    expect(procs.groupAlive(800)).toBe(true);
  });

  it('SIGTERM을 무시하는 그룹은 유예 뒤 SIGKILL로 종료한다', async () => {
    const { k, procs, run, runningJob } = await scene();
    const a = runningJob();
    procs.add(500, 500, 9000);
    procs.ignoreTerm.add(500);
    recordRunProcess(k.repo, a.run!.id, { pid: 500, pgid: 500, procStartTicks: 9000 });
    const report = await run();
    expect(procs.signals.map((s) => s.signal)).toEqual(['SIGTERM', 'SIGKILL']);
    expect(report.killedGroups).toEqual([500]);
  });

  it('종료를 확인하지 못하면 기동을 중단한다(중복 실행 방지)', async () => {
    const { k, procs, run, runningJob } = await scene();
    const a = runningJob();
    procs.add(500, 500, 9000);
    // SIGKILL도 듣지 않는 그룹을 흉내 낸다
    procs.killGroup = () => true;
    recordRunProcess(k.repo, a.run!.id, { pid: 500, pgid: 500, procStartTicks: 9000 });
    await expect(run()).rejects.toBeInstanceOf(RecoveryError);
  });

  it('명령 실행(command_runs)도 같은 규칙으로 종료·중단 처리하고, git·deploy는 원격 확인 표시를 남긴다', async () => {
    const { k, procs, run, runningJob } = await scene();
    const { job } = runningJob(false);
    const c1 = startCommandRun(k.repo, {
      jobId: job.id,
      kind: 'verify',
      command: 'npm test',
      logPath: '/l1',
    });
    const c2 = startCommandRun(k.repo, {
      jobId: job.id,
      kind: 'git',
      command: 'git push',
      logPath: '/l2',
    });
    const c3 = startCommandRun(k.repo, {
      jobId: job.id,
      kind: 'deploy',
      command: 'deploy',
      logPath: '/l3',
    });
    k.h.sqlite
      .prepare('UPDATE command_runs SET pid=900,pgid=900,proc_start_ticks=42 WHERE id=?')
      .run(c1.id);
    procs.add(900, 900, 42);
    const report = await run();
    expect(report.killedGroups).toEqual([900]);
    expect(report.interruptedCommands.sort()).toEqual([c1.id, c2.id, c3.id].sort());
    expect(listCommandRuns(k.repo, job.id).every((c) => c.status === 'interrupted')).toBe(true);
    expect(report.remoteCheck).toEqual([job.id]);
    expect(
      listServerStateByPrefix<{ kind: string }>(k.repo, `recovery.remote_check:${job.id}:`)
        .map((r) => r.value.kind)
        .sort(),
    ).toEqual(['deploy', 'git']);
  });

  it('대기 중인 작업(답변·자원)과 아직 해제 시각이 안 된 한도는 그대로 둔다', async () => {
    const { k, p, run } = await scene();
    const a = k.job(k.ticket(p.id));
    k.h.sqlite
      .prepare("UPDATE jobs SET state='waiting', wait_reason='answer' WHERE id=?")
      .run(a.id);
    const b = k.job(k.ticket(p.id));
    k.h.sqlite
      .prepare("UPDATE jobs SET state='waiting', wait_reason='limit', not_before_at=? WHERE id=?")
      .run(k.clock.now() + 60_000, b.id);
    const c = k.job(k.ticket(p.id));
    openLimitEvent(k.repo, { resumeAt: k.clock.now() + 60_000 });
    const report = await run();
    expect(report.limitReleased).toBe(false);
    expect(getJob(k.repo, a.id)?.state).toBe('waiting');
    expect(getJob(k.repo, b.id)?.waitReason).toBe('limit');
    expect(getJob(k.repo, c.id)?.queueRank).toBe(1);
    expect(getOpenLimitEvent(k.repo)).toBeDefined();
  });

  it('해제 시각이 지난 한도 사건은 즉시 닫고 한도 대기 작업을 재개한다', async () => {
    const { k, p, run } = await scene();
    const a = k.job(k.ticket(p.id));
    const b = k.job(k.ticket(p.id));
    const other = k.job(k.ticket(p.id));
    for (const j of [a, b]) {
      k.h.sqlite
        .prepare("UPDATE jobs SET state='waiting', wait_reason='limit' WHERE id=?")
        .run(j.id);
    }
    k.h.sqlite
      .prepare("UPDATE jobs SET state='waiting', wait_reason='answer' WHERE id=?")
      .run(other.id);
    openLimitEvent(k.repo, { resumeAt: k.clock.now() - 1 });
    const report = await run();
    expect(report.limitReleased).toBe(true);
    expect(getOpenLimitEvent(k.repo)).toBeUndefined();
    expect(getJob(k.repo, a.id)?.state).toBe('queued');
    expect(getJob(k.repo, b.id)?.state).toBe('queued');
    expect(getJob(k.repo, other.id)?.state).toBe('waiting');
  });

  it('onLimitReleased 훅이 있으면 훅이 재개를 맡고, 훅 오류는 삼킨다', async () => {
    const { k, p, run } = await scene();
    const a = k.job(k.ticket(p.id));
    const b = k.job(k.ticket(p.id));
    for (const j of [a, b]) {
      k.h.sqlite
        .prepare("UPDATE jobs SET state='waiting', wait_reason='limit' WHERE id=?")
        .run(j.id);
    }
    openLimitEvent(k.repo, { resumeAt: k.clock.now() });
    const seen: JobRow[] = [];
    await run({
      onLimitReleased: (j) => {
        seen.push(j);
        if (seen.length === 1) throw new Error('x');
      },
    });
    expect(seen).toHaveLength(2);
    expect(getJob(k.repo, a.id)?.state).toBe('waiting');
  });

  it('서버 중단 훅 오류는 삼키고, 7단계 afterJobs를 마지막에 실행한다', async () => {
    const { run, runningJob, k } = await scene();
    const { job } = runningJob();
    const order: string[] = [];
    await run({
      onServerInterrupted: () => {
        order.push('interrupt');
        throw new Error('x');
      },
      afterJobs: async () => {
        order.push('after');
      },
    });
    expect(order).toEqual(['interrupt', 'after']);
    expect(getJob(k.repo, job.id)?.state).toBe('queued');
  });

  it('작업이 이미 running이 아닌 run(고아)도 중단됨으로 닫는다', async () => {
    const { k, run, runningJob } = await scene();
    const { job, run: r } = runningJob();
    k.h.sqlite
      .prepare("UPDATE jobs SET state='canceled', finished_at=1, port_slot=NULL WHERE id=?")
      .run(job.id);
    const report = await run();
    expect(getRun(k.repo, r!.id)?.status).toBe('interrupted');
    expect(report.requeued).toEqual([]);
  });

  it('할 일이 없으면 빈 보고서를 돌려 준다', async () => {
    const { run } = await scene();
    expect(await run()).toEqual({
      killedGroups: [],
      interruptedRuns: [],
      interruptedCommands: [],
      requeued: [],
      stopped: [],
      limitReleased: false,
      remoteCheck: [],
    });
    expect(new FakeClock().now()).toBeGreaterThan(0);
  });

  it('옵션을 생략하면 기본 유예(20초)·간격으로 동작한다', async () => {
    const { k, procs, clock, runningJob } = await scene();
    const a = runningJob();
    procs.add(500, 500, 9000);
    procs.ignoreTerm.add(500);
    recordRunProcess(k.repo, a.run!.id, { pid: 500, pgid: 500, procStartTicks: 9000 });
    const t0 = clock.now();
    const report = await recoverOnStartup({ repo: k.repo, clock, log: nullLog, procs });
    expect(report.killedGroups).toEqual([500]);
    expect(clock.now() - t0).toBeGreaterThanOrEqual(20_000);
  });
});
