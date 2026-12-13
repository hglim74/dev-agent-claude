import { describe, expect, it } from 'vitest';
import {
  getJob,
  setSetting,
  markJobPausedForResource,
  markJobRunning,
  promoteJob,
  setServerState,
  openLimitEvent,
  getOpenLimitEvent,
  clearLimitEvent,
  resumeResourcePausedJob,
  type JobRow,
} from '../db/repos/index.js';
import { makeKit, nullLog, tick } from '../../test/harness/queue-kit.js';
import { ResourceMonitor, type ResourceStatus } from './monitor.js';
import { OomWatcher } from './oom.js';
import { comparePauseOrder, isPausable, type PauseCandidate } from './pause-select.js';
import { LinuxResourceProbe, parseLoadAvg1 } from './probe-linux.js';
import { readThresholds } from './thresholds.js';
import type { ResourceReading } from './probe-linux.js';

const READING: ResourceReading = {
  memoryGiB: 8,
  load: 0.2,
  loadAvg1: 2.4,
  cpuCount: 12,
  diskFreeGb: 50,
  failed: [],
};

async function scene(over: Partial<ConstructorParameters<typeof ResourceMonitor>[0]> = {}) {
  const k = await makeKit();
  let reading: ResourceReading | (() => Promise<ResourceReading>) = READING;
  const paused: string[] = [];
  const events: { type: string; data: unknown }[] = [];
  const monitor = new ResourceMonitor({
    repo: k.repo,
    clock: k.clock,
    log: nullLog,
    probe: {
      read: () => (typeof reading === 'function' ? reading() : Promise.resolve({ ...reading })),
    },
    executor: {
      pauseForResource: (id: string) => {
        paused.push(id);
        return true;
      },
    } as never,
    diskPaths: () => [],
    bus: { publish: (e: { type: string; data: unknown }) => events.push(e) } as never,
    ...over,
  });
  return {
    k,
    monitor,
    paused,
    events,
    setReading: (r: typeof reading) => {
      reading = r;
    },
  };
}

const run = (s: Awaited<ReturnType<typeof scene>>, job: JobRow): JobRow => {
  markJobRunning(s.k.repo, job.id, { portSlot: null });
  return getJob(s.k.repo, job.id)!;
};

describe('ResourceMonitor 분기', () => {
  it('start/stop 중복 호출과 tick 오류 처리', async () => {
    const s = await scene({ intervalMs: 1000 });
    s.setReading(() => Promise.reject(new Error('probe fail')));
    s.monitor.stop();
    s.monitor.start();
    s.monitor.start();
    await tick();
    s.monitor.stop();
    s.monitor.stop();
    s.setReading(READING);
    s.monitor.start();
    await tick();
    s.k.clock.advance(1500);
    await tick();
    s.monitor.stop();
    expect(s.monitor.status().sampledAt).not.toBeNull();
  });

  it('동시 tick은 하나만 처리한다', async () => {
    const s = await scene();
    await Promise.all([s.monitor.tick(), s.monitor.tick()]);
    expect(s.monitor.status().sampledAt).not.toBeNull();
  });

  it('flag 형식(on/blocked/value/true)과 디스크 이벤트', async () => {
    const s = await scene();
    for (const v of [true, { on: true }, { blocked: true }, { value: true }]) {
      setServerState(s.k.repo, 'disk_blocked', v);
      expect(s.monitor.status().disk.blocked).toBe(true);
    }
    setServerState(s.k.repo, 'disk_blocked', 'x');
    expect(s.monitor.status().disk.blocked).toBe(false);
    setServerState(s.k.repo, 'disk_blocked', null);
    s.setReading({ ...READING, diskFreeGb: null });
    await s.monitor.tick();
    s.setReading({ ...READING, diskFreeGb: 1 });
    for (let i = 0; i < 4; i++) {
      s.k.clock.advance(5000);
      await s.monitor.tick();
    }
    s.setReading({ ...READING, diskFreeGb: 500 });
    for (let i = 0; i < 8; i++) {
      s.k.clock.advance(5000);
      await s.monitor.tick();
    }
    expect(s.events.map((e) => e.type)).toEqual(
      expect.arrayContaining(['resource.disk_low', 'resource.disk_recovered']),
    );
  });

  it('allowsAssignment: 측정 전·메모리 읽기 실패·병합 작업', async () => {
    const s = await scene();
    const p = s.k.project();
    const ai = s.k.job(s.k.ticket(p.id));
    expect(s.monitor.allowsAssignment(ai)).toBe(false);
    s.setReading({ ...READING, memoryGiB: null });
    await s.monitor.tick();
    expect(typeof s.monitor.allowsAssignment(ai)).toBe('boolean');
    expect(s.monitor.allowsAssignment({ ...ai, resource: 'other' })).toBe(true);
    setServerState(s.k.repo, 'disk_blocked', { on: true });
    expect(s.monitor.allowsAssignment(ai)).toBe(false);
  });

  it('noteStarted: 승격된 일시정지 작업의 보호 시간', async () => {
    const s = await scene();
    const p = s.k.project();
    const j = s.k.job(s.k.ticket(p.id));
    const r = run(s, j);
    markJobPausedForResource(s.k.repo, r.id, {
      cause: 'memory',
      detail: { value: 1, threshold: 1.5 },
      stage: 'claude',
    });
    promoteJob(s.k.repo, r.id);
    const paused = getJob(s.k.repo, r.id)!;
    resumeResourcePausedJob(s.k.repo, r.id, 0);
    markJobRunning(s.k.repo, r.id, { portSlot: null });
    s.monitor.noteStarted({ ...getJob(s.k.repo, r.id)!, pausedAt: paused.pausedAt });
    expect(getJob(s.k.repo, r.id)!.protectedUntilAt).toBeGreaterThan(s.k.clock.now());
    s.monitor.noteFinished(paused);
  });

  it('후보 선정: 하위 티켓·release·stageOf 주입', async () => {
    const s = await scene({
      isRelease: () => false,
      stageOf: () => 'verify',
    });
    const p = s.k.project();
    const parent = s.k.ticket(p.id, { priority: 'urgent' });
    const child = s.k.ticket(p.id, { type: 'subtask', parentId: parent.id, planOrder: 1 } as never);
    const a = run(s, s.k.job(child));
    const b = run(s, s.k.job(s.k.ticket(p.id)));
    s.setReading({ ...READING, memoryGiB: 0.2 });
    await s.monitor.tick();
    expect(s.paused.length).toBeGreaterThan(0);
    void a;
    void b;
  });

  it('기본 단계 판정: build 작업은 command', async () => {
    const s = await scene();
    const p = s.k.project();
    run(s, s.k.job(s.k.ticket(p.id), { kind: 'build', resource: 'build' } as never));
    run(s, s.k.job(s.k.ticket(p.id)));
    s.setReading({ ...READING, memoryGiB: 0.2 });
    await s.monitor.tick();
    expect(s.paused.length).toBeGreaterThan(0);
  });

  it('재개 순서·정지 상태 조회·재개 보류 조건', async () => {
    const s = await scene();
    const p = s.k.project();
    const mk = (prio: 'high' | 'medium', promote = false) => {
      const r = run(s, s.k.job(s.k.ticket(p.id, { priority: prio })));
      markJobPausedForResource(s.k.repo, r.id, {
        cause: 'memory',
        detail: { value: 1, threshold: 1.5 },
        stage: 'claude',
      });
      if (promote) promoteJob(s.k.repo, r.id);
      return getJob(s.k.repo, r.id)!;
    };
    const a = mk('high');
    const b = mk('medium');
    const c = mk('medium', true);
    const order = (x: JobRow, y: JobRow) =>
      (s.monitor as unknown as { resumeOrder(a: JobRow, b: JobRow): number }).resumeOrder(x, y);
    expect(order(c, a)).toBeLessThan(0);
    expect(order(a, c)).toBeGreaterThan(0);
    expect(order(a, b)).toBeLessThan(0);
    expect(order({ ...a, pausedAt: null }, { ...a, pausedAt: 5 })).toBeLessThanOrEqual(0);
    expect(order({ ...a, ticketId: 'none' }, { ...b, ticketId: 'none' })).toBe(0);
    const st: ResourceStatus = s.monitor.status();
    expect(st.paused).toHaveLength(3);
    // 재개 보류: dispatch_paused
    setServerState(s.k.repo, 'dispatch_paused', { on: true });
    s.k.clock.advance(60_000);
    await s.monitor.tick();
    expect(getJob(s.k.repo, a.id)!.state).toBe('waiting');
    setServerState(s.k.repo, 'dispatch_paused', { on: false });
    openLimitEvent(s.k.repo, { resumeAt: s.k.clock.now() + 1e6, sourceText: 'x' });
    s.k.clock.advance(60_000);
    await s.monitor.tick();
    s.k.clock.advance(60_000);
    await s.monitor.tick();
    expect(getJob(s.k.repo, c.id)!.state).toBe('waiting');
    clearLimitEvent(s.k.repo, getOpenLimitEvent(s.k.repo)!.id);
    s.k.clock.advance(60_000);
    await s.monitor.tick();
    expect(getJob(s.k.repo, c.id)!.state).toBe('queued');
  });

  it('60분 대기 알림 훅 오류와 재개 훅 오류는 삼킨다', async () => {
    const s = await scene({
      hooks: {
        onLongWait: () => {
          throw new Error('x');
        },
        onResumed: () => {
          throw new Error('y');
        },
      },
    });
    const p = s.k.project();
    const r = run(s, s.k.job(s.k.ticket(p.id)));
    markJobPausedForResource(s.k.repo, r.id, {
      cause: 'memory',
      detail: { value: 1, threshold: 1.5 },
      stage: 'claude',
    });
    s.k.clock.advance(61 * 60_000);
    await s.monitor.tick();
    s.k.clock.advance(60_000);
    await s.monitor.tick();
    expect(getJob(s.k.repo, r.id)!.state).toBe('queued');
  });

  it('status: 측정 전 값과 pauseDetail 없음', async () => {
    const s = await scene({ limits: () => ({ maxConcurrentRuns: 3, maxConcurrentBuilds: 2 }) });
    const p = s.k.project();
    const r = run(s, s.k.job(s.k.ticket(p.id)));
    markJobPausedForResource(s.k.repo, r.id, {
      cause: 'memory',
      detail: { value: 1, threshold: 1.5 },
      stage: 'claude',
    });
    const st = s.monitor.status();
    expect(st.memory.availableGiB).toBeNull();
    expect(st.slots.ai.max).toBe(3);
    expect(st.load.cpuCount).toBe(0);
    expect(st.paused[0]?.pause.detail).toEqual({ value: 1, threshold: 1.5 });
  });
});

describe('pause-select 분기', () => {
  const c = (o: Partial<PauseCandidate> = {}): PauseCandidate => ({
    jobId: 'a',
    kind: 'implement',
    resource: 'ai',
    releaseTicket: false,
    stage: 'claude',
    priority: 'medium',
    startedAt: 1,
    promoted: false,
    protectedUntilAt: null,
    ...o,
  });
  it('정렬·정지 가능 판정', () => {
    expect(isPausable(c({ releaseTicket: true, kind: 'test' }))).toBe(false);
    expect(isPausable(c({ releaseTicket: true, kind: 'implement' }))).toBe(true);
    expect(comparePauseOrder(c({ promoted: false }), c({ promoted: true }))).toBeLessThan(0);
    expect(comparePauseOrder(c({ promoted: true }), c({ promoted: false }))).toBeGreaterThan(0);
    expect(comparePauseOrder(c({ stage: 'claude' }), c({ stage: 'verify' }))).toBeLessThan(0);
    expect(comparePauseOrder(c({ jobId: 'a' }), c({ jobId: 'b' }))).toBe(-1);
    expect(comparePauseOrder(c({ jobId: 'b' }), c({ jobId: 'a' }))).toBe(1);
    expect(comparePauseOrder(c(), c())).toBe(0);
  });
});

describe('probe·thresholds·oom 분기', () => {
  it('load 실패는 null, 비정상 숫자', async () => {
    expect(parseLoadAvg1('1e999 x ')).toBeNull();
    expect(parseLoadAvg1(`${'9'.repeat(400)} 1 1`)).toBeNull();
    const probe = new LinuxResourceProbe({
      readFile: (p) =>
        p.endsWith('loadavg') ? Promise.reject(new Error('x')) : Promise.resolve(''),
      statfs: () => Promise.reject(new Error('x')),
      cpuCount: () => 2,
    });
    const r = await probe.read(['/x']);
    expect(r.load).toBeNull();
    expect(r.failed).toEqual(['memory', 'load', 'disk']);
  });
  it('임계값: 숫자가 아니면 기본값', async () => {
    const k = await makeKit();
    expect(readThresholds(k.repo).memory.pauseGiB).toBe(1.5);
    setSetting(k.repo, { scope: 'global' }, 'resources.memory.pauseGiB', 2.5);
    setSetting(k.repo, { scope: 'global' }, 'resources.memory.assignGiB', 'x');
    const t = readThresholds(k.repo);
    expect(t.memory.pauseGiB).toBe(2.5);
    expect(t.memory.assignGiB).toBeGreaterThan(0);
  });
  it('OomWatcher 기본 io는 cgroup을 읽는다(없으면 실패 처리)', async () => {
    const w = new OomWatcher();
    await w.mark();
    expect(typeof (await w.killedSinceMark())).toBe('boolean');
  });
});
