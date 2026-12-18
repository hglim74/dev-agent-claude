import { describe, expect, it } from 'vitest';
import { FakeListeningPorts } from '../adapters/host/listening-ports.js';
import {
  addRelation,
  getJob,
  markJobRunning,
  setSetting,
  updateTicket,
  type JobRow,
} from '../db/repos/index.js';
import { JobRunner } from '../engine/job-runner.js';
import { ManualExecutor, makeKit, nullLog, tick, type Kit } from '../../test/harness/queue-kit.js';
import { AI_START_INTERVAL_MS, BuildSlots, readConcurrencyLimits } from './limits.js';
import { ParallelGate } from './parallel-gate.js';
import { Scheduler } from './scheduler.js';
import { portRangeOfJob } from './test-ports.js';

// TS-PAR(티켓 단위): 의존 없는 요청 티켓은 동시에 running, 중복 배정 거부, 포트 분리. 하위 티켓은 19 3.2절 조건을 따른다.

async function setup(opts: { listening?: FakeListeningPorts; maxRuns?: number } = {}) {
  const k = await makeKit();
  const ex = new ManualExecutor();
  const runner = new JobRunner({ repo: k.repo, clock: k.clock, log: nullLog });
  for (const kind of ['implement', 'analyze', 'merge'] as const) runner.register(kind, ex);
  const gate = new ParallelGate(k.repo);
  const scheduler = new Scheduler({
    repo: k.repo,
    clock: k.clock,
    log: nullLog,
    runner,
    buildSlots: new BuildSlots(() => readConcurrencyLimits(k.repo).maxConcurrentBuilds),
    limits: () => ({ maxConcurrentRuns: opts.maxRuns ?? 4, maxConcurrentBuilds: 1 }),
    hooks: {
      subtaskStartBlock: (_j, t) => {
        const b = gate.subtaskBlock(t);
        if (!b) return null;
        return b.reason === 'dependency' || b.reason === 'sequence'
          ? 'dependency'
          : 'subtask_start';
      },
    },
    listeningPorts: opts.listening,
  });
  return { k, ex, scheduler, gate };
}

const next = (k: Kit): void => k.clock.advance(AI_START_INTERVAL_MS);

function family(k: Kit, projectId: string) {
  const parent = k.ticket(projectId);
  updateTicket(k.repo, parent.id, { status: 'implementing' });
  const sub = (order: number, files: string[] | null) =>
    k.ticket(projectId, {
      type: 'subtask',
      parentId: parent.id,
      planOrder: order,
      origin: 'plan',
      changeFiles: files,
    });
  return { parent, sub };
}

describe('TS-PAR: 요청 티켓 병렬 실행', () => {
  it('의존 없는 두 티켓은 동시에 running이고 시험 포트가 겹치지 않는다', async () => {
    const { k, scheduler } = await setup();
    const p = k.project();
    const a = k.job(k.ticket(p.id));
    const b = k.job(k.ticket(p.id));
    const first = scheduler.dispatchOnce();
    next(k);
    const second = scheduler.dispatchOnce();
    const started = [...first.started, ...second.started];
    expect(started.map((j) => j.id).sort()).toEqual([a.id, b.id].sort());
    const slots = started.map((j) => getJob(k.repo, j.id)!.portSlot);
    expect(new Set(slots).size).toBe(2);
    const ranges = started.map((j) => portRangeOfJob(getJob(k.repo, j.id)!)!);
    expect(ranges[0]!.portEnd).toBeLessThan(ranges[1]!.portBase);
  });

  it('같은 티켓·이미 running인 작업은 중복 배정하지 않는다', async () => {
    const { k, scheduler } = await setup();
    const p = k.project();
    const t = k.ticket(p.id);
    const j1 = k.job(t);
    // 한 티켓에는 진행 중 작업이 1개뿐이라 두 번째 등록 자체가 거부된다(고유 인덱스)
    expect(() => k.job(t, { kind: 'analyze', persona: 'requirements_analyst' })).toThrow(/UNIQUE/);
    expect(scheduler.dispatchOnce().started).toHaveLength(1);
    // 이미 running인 작업을 다시 running으로 만들 수 없다
    expect(markJobRunning(k.repo, j1.id, { portSlot: 5 })).toBe(false);
    next(k);
    expect(scheduler.dispatchOnce().started).toHaveLength(0);
  });

  it('범위 안에 이미 열린 포트가 있으면 다음 번호를 쓰고, 끝난 작업의 번호는 재사용한다', async () => {
    const listening = new FakeListeningPorts();
    listening.ports.add(20042);
    const { k, ex, scheduler } = await setup({ listening });
    const p = k.project();
    const a = k.job(k.ticket(p.id));
    expect(scheduler.dispatchOnce().started[0]!.portSlot).toBe(1);
    next(k);
    const b = k.job(k.ticket(p.id));
    expect(scheduler.dispatchOnce().started[0]!.portSlot).toBe(2);
    ex.finish(a.id, { outcome: 'succeeded' } as never);
    await tick();
    listening.ports.clear();
    next(k);
    const c = k.job(k.ticket(p.id));
    const r = scheduler.dispatchOnce();
    expect(r.started.map((j) => j.id)).toEqual([c.id]);
    expect(r.started[0]!.portSlot).toBe(0);
    expect(b.id).not.toBe(c.id);
  });

  it('모든 번호 범위에 열린 포트가 있으면 slot으로 막힌다', async () => {
    const listening = new FakeListeningPorts();
    for (let i = 0; i < 16; i++) listening.ports.add(20000 + i * 100);
    const { k, scheduler } = await setup({ listening });
    const j = k.job(k.ticket(k.project().id));
    expect(scheduler.dispatchOnce().blocked.get(j.id)).toBe('slot');
  });
});

describe('하위 티켓 순차 실행 (19 3.2절)', () => {
  it('파일이 겹치지 않아도 앞 순번이 done·canceled가 될 때까지 하나씩만 착수한다', async () => {
    const { k, scheduler, gate } = await setup();
    const p = k.project();
    const { sub } = family(k, p.id);
    const s13 = sub(1, ['lib/db/']);
    const s14 = sub(2, ['lib/auth.dart']);
    const s15 = sub(3, ['docs/help.md']);
    const s16 = sub(4, ['lib/auth.dart']);
    addRelation(k.repo, s14.id, s13.id, 'depends_on');
    const [j13, j14, j15, j16] = [s13, s14, s15, s16].map((t) => k.job(t)) as [
      JobRow,
      JobRow,
      JobRow,
      JobRow,
    ];
    expect(scheduler.explain(j13.id)).toBeNull();
    expect(scheduler.explain(j14.id)).toBe('dependency');
    expect(scheduler.explain(j15.id)).toBe('dependency');
    expect(scheduler.explain(j16.id)).toBe('dependency');
    expect(gate.describe(j14)).toBe(`선행 ${s13.key} 대기`);
    expect(gate.describe(j15)).toBe(`앞 단계 ${s13.key} 대기`);

    updateTicket(k.repo, s13.id, { status: 'done', resolution: 'completed' });
    expect(scheduler.explain(j14.id)).toBeNull();
    expect(scheduler.explain(j15.id)).toBe('dependency');
    expect(gate.describe(j15)).toBe(`앞 단계 ${s14.key} 대기`);
    updateTicket(k.repo, s14.id, { status: 'canceled', resolution: 'canceled' });
    expect(scheduler.explain(j15.id)).toBeNull();
    expect(scheduler.explain(j16.id)).toBe('dependency');
    updateTicket(k.repo, s15.id, { status: 'done', resolution: 'completed' });
    expect(scheduler.explain(j16.id)).toBeNull();
  });

  it('changeFiles가 없어도 같은 규칙(앞 순번이 끝날 때까지 직렬)', async () => {
    const { k, scheduler } = await setup();
    const p = k.project();
    const { sub } = family(k, p.id);
    const a = sub(1, ['a.ts']);
    const b = sub(2, null);
    k.job(a);
    const jb = k.job(b);
    expect(scheduler.explain(jb.id)).toBe('dependency');
    updateTicket(k.repo, a.id, { status: 'canceled', resolution: 'canceled' });
    expect(scheduler.explain(jb.id)).toBeNull();
  });

  it('상위가 implementing이 아니거나 응답 대기면 시작하지 않는다', async () => {
    const { k, scheduler } = await setup();
    const p = k.project();
    const { parent, sub } = family(k, p.id);
    const j = k.job(sub(1, ['a']));
    expect(scheduler.explain(j.id)).toBeNull();
    updateTicket(k.repo, parent.id, { waitingFor: 'answer' });
    expect(scheduler.explain(j.id)).toBe('subtask_start');
    updateTicket(k.repo, parent.id, { waitingFor: 'none', status: 'spec_review' });
    expect(scheduler.explain(j.id)).toBe('subtask_start');
  });

  it('maxSteps.impl: 완료 수 + 착수 중인 하위 수가 한도 미만일 때만 착수한다', async () => {
    const { k, scheduler, gate } = await setup();
    const p = k.project();
    const { parent, sub } = family(k, p.id);
    setSetting(k.repo, { scope: 'global' }, 'maxSteps.impl', 3);
    expect(gate.maxSteps(p.id)).toBe(3);
    updateTicket(k.repo, parent.id, { stepsSinceConfirm: 2 });
    const j = k.job(sub(1, ['a']));
    expect(scheduler.explain(j.id)).toBeNull();
    updateTicket(k.repo, parent.id, { stepsSinceConfirm: 3 });
    expect(scheduler.explain(j.id)).toBe('subtask_start');
    setSetting(k.repo, { scope: 'project', projectId: p.id }, 'maxSteps.impl', 10);
    expect(scheduler.explain(j.id)).toBeNull();
  });
});
