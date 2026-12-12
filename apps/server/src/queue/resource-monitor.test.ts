import { describe, expect, it } from 'vitest';
import {
  getJob,
  getServerState,
  enqueueJob,
  markJobRunning,
  openLimitEvent,
  setServerState,
  updateTicket,
  type JobRow,
} from '../db/repos/index.js';
import { JobRunner, type JobContext, type JobResult } from '../engine/job-runner.js';
import { ManualExecutor, makeKit, nullLog, tick, type Kit } from '../../test/harness/queue-kit.js';
import { ResourceMonitor } from '../resources/monitor.js';
import type { ResourceReading } from '../resources/probe-linux.js';

// TS-RES: ResourceProbe 시계열 주입. 정지 선정·비상·회복 구간·30초 재개·retry_count 불변.

class Series {
  r: ResourceReading = {
    memoryGiB: 8,
    load: 0.2,
    loadAvg1: 2.4,
    cpuCount: 12,
    diskFreeGb: 50,
    failed: [],
  };
  set(p: Partial<ResourceReading>): void {
    this.r = { ...this.r, ...p };
  }
  read = (): Promise<ResourceReading> => Promise.resolve({ ...this.r });
}

/** `abortKind()==='resource'`이면 자원 일시정지로 돌아오는 실행기 */
class PausableExecutor extends ManualExecutor {
  override execute = (ctx: JobContext): Promise<JobResult> => {
    this.started.push(ctx);
    return new Promise((resolve) => {
      ctx.signal.addEventListener('abort', () => {
        resolve({
          status: 'interrupted',
          reason: ctx.abortKind() === 'resource' ? 'resource' : 'stop',
        });
      });
      (this as unknown as { resolvers: Map<string, (r: JobResult) => void> }).resolvers.set(
        ctx.job.id,
        resolve,
      );
    });
  };
}

async function scene(opts: { thresholds?: undefined } = {}) {
  void opts;
  const k = await makeKit();
  const ex = new PausableExecutor();
  const resumed: JobRow[] = [];
  const alerts: JobRow[] = [];
  const runner = new JobRunner({ repo: k.repo, clock: k.clock, log: nullLog });
  for (const kind of ['implement', 'build', 'merge'] as const) runner.register(kind, ex);
  const series = new Series();
  const monitor = new ResourceMonitor({
    repo: k.repo,
    clock: k.clock,
    log: nullLog,
    probe: series,
    executor: runner,
    diskPaths: () => [],
    hooks: { onResumed: (j) => resumed.push(j), onLongWait: (j) => alerts.push(j) },
  });
  return { k, ex, runner, series, monitor, resumed, alerts };
}

async function startJob(s: Awaited<ReturnType<typeof scene>>, job: JobRow): Promise<JobRow> {
  markJobRunning(s.k.repo, job.id, { portSlot: null });
  const running = getJob(s.k.repo, job.id)!;
  s.monitor.noteStarted(running);
  void s.runner.start(running);
  await tick();
  return running;
}

async function ticks(s: Awaited<ReturnType<typeof scene>>, n: number): Promise<void> {
  for (let i = 0; i < n; i++) {
    s.k.clock.advance(5_000);
    await s.monitor.tick();
    await tick();
  }
}

function twoAi(s: Awaited<ReturnType<typeof scene>>, k: Kit) {
  const p = k.project();
  const a = k.job(k.ticket(p.id, { priority: 'high' }));
  const b = k.job(k.ticket(p.id, { priority: 'medium' }));
  return { a, b };
}

describe('ResourceMonitor 일시정지 (19 7절)', () => {
  it('메모리 M < 1.5GiB가 15초 지속되면 1개만 정지하고 retry_count·interrupt_count는 그대로다', async () => {
    const s = await scene();
    const { a, b } = twoAi(s, s.k);
    await startJob(s, a);
    await startJob(s, b);
    s.series.set({ memoryGiB: 1.2 });
    await ticks(s, 2);
    expect(getJob(s.k.repo, b.id)!.state).toBe('running'); // 아직 2회
    await ticks(s, 1);
    const paused = getJob(s.k.repo, b.id)!;
    expect(paused.state).toBe('waiting');
    expect(paused.waitReason).toBe('resource');
    expect(paused.pauseCause).toBe('memory');
    expect(JSON.parse(paused.pauseDetailJson!)).toEqual({ value: 1.2, threshold: 1.5 });
    expect(paused.pauseStage).toBe('claude');
    expect(paused.pauseCount).toBe(1);
    expect(paused.retryCount).toBe(0);
    expect(paused.interruptCount).toBe(0);
    expect(paused.limitWaitCount).toBe(0);
    expect(getJob(s.k.repo, a.id)!.state).toBe('running'); // high 티켓 A는 남는다
  });

  it('정지 뒤 30초 동안은 다시 정지하지 않고, 그 뒤에도 AI가 1개뿐이면 정지하지 않는다', async () => {
    const s = await scene();
    const { a, b } = twoAi(s, s.k);
    await startJob(s, a);
    await startJob(s, b);
    s.series.set({ memoryGiB: 1.2 });
    await ticks(s, 3);
    expect(getJob(s.k.repo, b.id)!.state).toBe('waiting');
    await ticks(s, 12); // 60초 더 부족해도 마지막 AI(A)는 지킨다(8.3절)
    expect(getJob(s.k.repo, a.id)!.state).toBe('running');
  });

  it('비상 M < 0.75GiB는 30초를 기다리지 않고 표본마다 1개씩, 마지막 AI도 정지한다', async () => {
    const s = await scene();
    const { a, b } = twoAi(s, s.k);
    await startJob(s, a);
    await startJob(s, b);
    s.series.set({ memoryGiB: 0.5 });
    await ticks(s, 1);
    expect(getJob(s.k.repo, b.id)!.pauseCause).toBe('memory_emergency');
    await ticks(s, 1);
    expect(getJob(s.k.repo, a.id)!.state).toBe('waiting');
  });

  it('디스크 D < 2GB는 표본 1회로 정지 가능한 작업 전부를 멈춘다(merge는 계속)', async () => {
    const s = await scene();
    const p = s.k.project();
    const a = s.k.job(s.k.ticket(p.id));
    const b = s.k.job(s.k.ticket(p.id));
    const m = s.k.job(s.k.ticket(p.id), { kind: 'merge', resource: 'other' });
    await startJob(s, a);
    await startJob(s, b);
    await startJob(s, m);
    s.series.set({ diskFreeGb: 1.8 });
    await ticks(s, 1);
    expect(getJob(s.k.repo, a.id)!.pauseCause).toBe('disk');
    expect(getJob(s.k.repo, b.id)!.pauseCause).toBe('disk');
    expect(getJob(s.k.repo, m.id)!.state).toBe('running');
    expect(getServerState<{ on: boolean }>(s.k.repo, 'disk_blocked')?.value.on).toBe(true);
  });

  it('측정 실패(EACCES)는 연속 횟수를 0으로 돌려 정지를 늦춘다', async () => {
    const s = await scene();
    const { a, b } = twoAi(s, s.k);
    await startJob(s, a);
    await startJob(s, b);
    s.series.set({ memoryGiB: 1.2 });
    await ticks(s, 2);
    s.series.set({ memoryGiB: null, failed: ['memory'] });
    await ticks(s, 1);
    s.series.set({ memoryGiB: 1.2, failed: [] });
    await ticks(s, 2);
    expect(getJob(s.k.repo, b.id)!.state).toBe('running');
    await ticks(s, 1);
    expect(getJob(s.k.repo, b.id)!.state).toBe('waiting');
  });
});

describe('ResourceMonitor 재개·승격 (19 8절)', () => {
  async function paused() {
    const s = await scene();
    const { a, b } = twoAi(s, s.k);
    await startJob(s, a);
    await startJob(s, b);
    s.series.set({ memoryGiB: 1.2 });
    await ticks(s, 3);
    expect(getJob(s.k.repo, b.id)!.state).toBe('waiting');
    return { s, a, b };
  }

  it('정지와 재개 기준 사이(M=2.5GiB)에서는 5분이 지나도 재개하지 않는다(ACC-RES-2)', async () => {
    const { s, b } = await paused();
    s.series.set({ memoryGiB: 2.5 });
    await ticks(s, 60);
    expect(getJob(s.k.repo, b.id)!.state).toBe('waiting');
    expect(s.resumed).toHaveLength(0);
  });

  it('E ≥ 4.0·L < 0.6이 60초 지속되면 재개하고 retry_count는 그대로다', async () => {
    const { s, b } = await paused();
    s.series.set({ memoryGiB: 8 });
    await ticks(s, 11);
    expect(getJob(s.k.repo, b.id)!.state).toBe('waiting');
    await ticks(s, 1);
    const j = getJob(s.k.repo, b.id)!;
    expect(j.state).toBe('queued');
    expect(j.retryCount).toBe(0);
    expect(s.resumed.map((x) => x.id)).toEqual([b.id]);
  });

  it('재개는 30초에 1개씩이고 승격된 작업이 먼저다', async () => {
    const s = await scene();
    const p = s.k.project();
    const jobs = [0, 1, 2, 3].map(() => s.k.job(s.k.ticket(p.id)));
    for (const j of jobs) await startJob(s, j);
    // 네 작업 중 세 개를 정지(비상): 표본마다 1개. 하나는 계속 실행 중이라 8.3절 시작 보장은 적용되지 않는다.
    s.series.set({ memoryGiB: 0.5 });
    await ticks(s, 3);
    expect(jobs.filter((j) => getJob(s.k.repo, j.id)!.state === 'waiting')).toHaveLength(3);
    s.series.set({ memoryGiB: 2.5 }); // 비상 해제(정지·재개 기준 사이)
    jobs.splice(0, jobs.length, ...jobs.filter((j) => getJob(s.k.repo, j.id)!.state === 'waiting'));
    // 가장 나중에 멈춘 작업을 승격으로 표시
    const last = jobs
      .map((j) => getJob(s.k.repo, j.id)!)
      .sort((x, y) => y.pausedAt! - x.pausedAt!)[0]!;
    s.k.h.sqlite.prepare('UPDATE jobs SET promoted_at = ? WHERE id = ?').run(1, last.id);
    s.series.set({ memoryGiB: 8 });
    // 막 시작한 작업의 몫(60초)이 지나고 E ≥ 4.0이 60초 이어질 때까지
    for (let i = 0; i < 40 && s.resumed.length === 0; i++) await ticks(s, 1);
    expect(s.resumed.map((x) => x.id)[0]).toBe(last.id);
    expect(s.resumed).toHaveLength(1);
    await ticks(s, 5); // 25초: 아직 30초가 안 지났다
    expect(s.resumed).toHaveLength(1);
    await ticks(s, 1);
    expect(s.resumed).toHaveLength(2);
  });

  it('일시정지 30분이 지나면 승격한다', async () => {
    const { s, b } = await paused();
    s.series.set({ memoryGiB: 2.5 });
    await ticks(s, 30 * 12 + 1);
    expect(getJob(s.k.repo, b.id)!.promotedAt).not.toBeNull();
  });

  it('60분 대기하면 알림을 1회 보낸다', async () => {
    const { s } = await paused();
    s.series.set({ memoryGiB: 2.5 });
    await ticks(s, 60 * 12 + 2);
    expect(s.alerts).toHaveLength(1);
  });

  it('재개된 작업은 시작 직후 5분 동안(승격 15분) 정지 대상에서 제외된다', async () => {
    const { s, a, b } = await paused();
    s.series.set({ memoryGiB: 8 });
    await ticks(s, 12);
    markJobRunning(s.k.repo, b.id, { portSlot: null });
    const again = getJob(s.k.repo, b.id)!;
    s.monitor.noteStarted(again);
    const prot = getJob(s.k.repo, b.id)!;
    expect(prot.protectedUntilAt).toBe(s.k.clock.now() + 5 * 60_000);
    expect(prot.pausedAt).toBeNull(); // 정지 표시는 지워진다
    void a;
  });

  it('열린 사용량 한도가 있으면 AI 작업은 재개하지 않는다', async () => {
    const { s, b } = await paused();
    openLimitEvent(s.k.repo, { resumeAt: 9e12 });
    s.series.set({ memoryGiB: 8 });
    await ticks(s, 20);
    expect(getJob(s.k.repo, b.id)!.state).toBe('waiting');
  });
});

describe('ResourceMonitor 배정 조건 (19 6.1절·8.3절)', () => {
  it('표본 전에는 배정하지 않고, 정상이면 허용하며, 시작한 작업의 메모리 몫을 표본 사이에도 뺀다', async () => {
    const s = await scene();
    const p = s.k.project();
    const j1 = s.k.job(s.k.ticket(p.id));
    const j2 = s.k.job(s.k.ticket(p.id));
    expect(s.monitor.allowsAssignment(j1)).toBe(false);
    s.series.set({ memoryGiB: 5 });
    await ticks(s, 1);
    expect(s.monitor.allowsAssignment(j1)).toBe(true);
    s.monitor.noteStarted({ ...j1, state: 'running' });
    markJobRunning(s.k.repo, j1.id, { portSlot: null });
    // E = 5 − 1.5 = 3.5 → 한 개 더 가능, 둘째를 시작하면 2.0으로 불허
    expect(s.monitor.allowsAssignment(j2)).toBe(true);
    s.monitor.noteStarted({ ...j2, state: 'running' });
    expect(s.monitor.allowsAssignment(s.k.job(s.k.ticket(p.id)))).toBe(false);
  });

  it('merge는 디스크 조건만 본다', async () => {
    const s = await scene();
    const p = s.k.project();
    const m = s.k.job(s.k.ticket(p.id), { kind: 'merge', resource: 'other' });
    s.series.set({ memoryGiB: 1.0, load: 5 });
    await ticks(s, 1);
    expect(s.monitor.allowsAssignment(m)).toBe(true);
    s.series.set({ diskFreeGb: 4 });
    await ticks(s, 1);
    expect(s.monitor.allowsAssignment(m)).toBe(false);
  });

  it('최소 1개 보장: ai·build가 0개이고 M ≥ 1.5GiB면 부하가 높아도 1개는 시작한다', async () => {
    const s = await scene();
    const p = s.k.project();
    const j1 = s.k.job(s.k.ticket(p.id));
    s.series.set({ memoryGiB: 2.0, load: 1.0 });
    await ticks(s, 1);
    expect(s.monitor.allowsAssignment(j1)).toBe(true);
    markJobRunning(s.k.repo, j1.id, { portSlot: null });
    expect(s.monitor.allowsAssignment(s.k.job(s.k.ticket(p.id)))).toBe(false);
  });

  it('M < 1.5GiB이거나 disk_blocked면 보장하지 않는다', async () => {
    const s = await scene();
    const p = s.k.project();
    const j1 = s.k.job(s.k.ticket(p.id));
    s.series.set({ memoryGiB: 1.4 });
    await ticks(s, 1);
    expect(s.monitor.allowsAssignment(j1)).toBe(false);
    s.series.set({ memoryGiB: 2.0, diskFreeGb: 4 });
    await ticks(s, 1);
    expect(s.monitor.allowsAssignment(j1)).toBe(false);
  });
});

describe('ResourceMonitor 상태 조회 (12 11.4절)', () => {
  it('측정값·임계값·슬롯·정지 작업을 돌려주고 읽지 못한 값은 null이다', async () => {
    const s = await scene();
    expect(s.monitor.status().memory.availableGiB).toBeNull();
    const { a, b } = twoAi(s, s.k);
    await startJob(s, a);
    await startJob(s, b);
    s.series.set({ memoryGiB: 1.2, load: null, failed: ['load'] });
    await ticks(s, 1);
    const st = s.monitor.status();
    expect(st.memory).toMatchObject({
      availableGiB: 1.2,
      assign: 3,
      pause: 1.5,
      emergency: 0.75,
      resume: 4,
    });
    expect(st.load.value).toBeNull();
    expect(st.disk).toMatchObject({ freeGb: 50, blocked: false, assign: 5, pause: 2, resume: 6 });
    expect(st.slots.ai.running).toBe(2);
    void enqueueJob;
    void setServerState;
    void updateTicket;
  });
});
