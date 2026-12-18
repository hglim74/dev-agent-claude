import { describe, expect, it } from 'vitest';
import {
  addRelation,
  enqueueJob,
  getJob,
  openLimitEvent,
  setServerState,
  setSetting,
  updateTicket,
  acquireCleanupLock,
  startCleanupRun,
  markJobWaiting,
  type JobRow,
} from '../db/repos/index.js';
import { JobRunner } from '../engine/job-runner.js';
import { ManualExecutor, makeKit, nullLog, tick, type Kit } from '../../test/harness/queue-kit.js';
import { AI_START_INTERVAL_MS, BuildSlots, readConcurrencyLimits } from './limits.js';
import { Scheduler, type SchedulerHooks } from './scheduler.js';
import type { ModuleLogger } from '../logging/index.js';

async function setup(
  opts: { hooks?: SchedulerHooks; kinds?: JobRow['kind'][]; log?: ModuleLogger } = {},
) {
  const k = await makeKit();
  const ex = new ManualExecutor();
  const runner = new JobRunner({ repo: k.repo, clock: k.clock, log: nullLog });
  for (const kind of opts.kinds ?? [
    'implement',
    'analyze',
    'spec_plan',
    'impl_plan',
    'merge',
    'merge_sub',
    'claude_init',
    'build',
    'test',
    'guide',
  ]) {
    runner.register(kind, ex);
  }
  const buildSlots = new BuildSlots(() => readConcurrencyLimits(k.repo).maxConcurrentBuilds);
  const scheduler = new Scheduler({
    repo: k.repo,
    clock: k.clock,
    log: opts.log ?? nullLog,
    runner,
    buildSlots,
    limits: () => readConcurrencyLimits(k.repo),
    hooks: opts.hooks,
  });
  return { k, ex, runner, buildSlots, scheduler };
}

const nextAi = (k: Kit): void => k.clock.advance(AI_START_INTERVAL_MS);

describe('Scheduler 배정 조건 (08 3.3절)', () => {
  it('실행기가 없는 종류는 배정하지 않는다', async () => {
    const { k, scheduler } = await setup({ kinds: ['analyze'] });
    const p = k.project();
    const j = k.job(k.ticket(p.id));
    const r = scheduler.dispatchOnce();
    expect(r.started).toEqual([]);
    expect(r.blocked.get(j.id)).toBe('no_executor');
    expect(scheduler.explain(j.id)).toBe('no_executor');
  });

  it('active 프로젝트만. setup 프로젝트는 setup 티켓의 작업만', async () => {
    const { k, scheduler } = await setup();
    const setupP = k.project('s1', 'setup');
    const arch = k.project('a1', 'archived');
    const normal = k.job(k.ticket(setupP.id));
    const archived = k.job(k.ticket(arch.id));
    const initTicket = k.ticket(setupP.id, { type: 'setup', origin: 'system' });
    const init = k.job(initTicket, { kind: 'claude_init' });
    const r = scheduler.dispatchOnce();
    expect(r.blocked.get(normal.id)).toBe('project');
    expect(r.blocked.get(archived.id)).toBe('project');
    expect(r.started.map((j) => j.id)).toEqual([init.id]);
  });

  it('dispatch_paused·disk_blocked가 켜져 있으면 아무것도 배정하지 않고, ai_blocked는 ai·build만 막는다', async () => {
    const { k, scheduler } = await setup();
    const p = k.project();
    const ai = k.job(k.ticket(p.id));
    expect(scheduler.explain(ai.id)).toBeNull();
    setServerState(k.repo, 'dispatch_paused', true);
    expect(scheduler.explain(ai.id)).toBe('dispatch_paused');
    setServerState(k.repo, 'dispatch_paused', { on: false });
    setServerState(k.repo, 'disk_blocked', { on: true });
    expect(scheduler.explain(ai.id)).toBe('disk_blocked');
    setServerState(k.repo, 'disk_blocked', false);
    setServerState(k.repo, 'ai_blocked', { blocked: true });
    expect(scheduler.explain(ai.id)).toBe('ai_blocked');
    const merge = k.job(k.ticket(p.id), { kind: 'merge', resource: 'other' });
    expect(scheduler.explain(merge.id)).toBeNull();
    const build = k.job(k.ticket(p.id), { kind: 'build', resource: 'build' });
    expect(scheduler.explain(build.id)).toBe('ai_blocked');
    setServerState(k.repo, 'ai_blocked', 'x');
    expect(scheduler.explain(ai.id)).toBeNull();
  });

  it('AI 슬롯: maxConcurrentRuns(기본 2)와 5초에 1개 제한', async () => {
    const { k, scheduler } = await setup();
    const p = k.project();
    const jobs = [0, 1, 2].map(() => k.job(k.ticket(p.id)));
    let r = scheduler.dispatchOnce();
    expect(r.started.map((j) => j.id)).toEqual([jobs[0]!.id]);
    expect(r.blocked.get(jobs[1]!.id)).toBe('ai_rate');
    nextAi(k);
    r = scheduler.dispatchOnce();
    expect(r.started.map((j) => j.id)).toEqual([jobs[1]!.id]);
    nextAi(k);
    r = scheduler.dispatchOnce();
    expect(r.started).toEqual([]);
    expect(r.blocked.get(jobs[2]!.id)).toBe('ai_slot');
    setSetting(k.repo, { scope: 'global' }, 'maxConcurrentRuns', 3, null);
    expect(scheduler.dispatchOnce().started.map((j) => j.id)).toEqual([jobs[2]!.id]);
  });

  it('포트 번호는 가장 작은 빈 번호부터 배정한다', async () => {
    const { k, scheduler } = await setup();
    const p = k.project();
    const first = k.job(k.ticket(p.id));
    expect(scheduler.dispatchOnce().started.map((j) => j.id)).toEqual([first.id]);
    expect(getJob(k.repo, first.id)?.portSlot).toBe(0);
    nextAi(k);
    const other = k.job(k.ticket(p.id));
    scheduler.dispatchOnce();
    expect(getJob(k.repo, other.id)?.portSlot).toBe(1);
  });

  it('포트 번호 16개가 모두 쓰이면 slot으로 막는다', async () => {
    const { k, scheduler } = await setup();
    const p = k.project();
    for (let i = 0; i < 16; i++) {
      const t = k.ticket(p.id);
      const j = enqueueJob(k.repo, {
        projectId: p.id,
        ticketId: t.id,
        kind: 'merge',
        resource: 'other',
      });
      k.h.sqlite.prepare("UPDATE jobs SET state='running', port_slot=? WHERE id=?").run(i, j.id);
      // 머지는 프로젝트당 1개 유일 인덱스가 있어 프로젝트를 나눈다
      k.h.sqlite.prepare('UPDATE jobs SET project_id=? WHERE id=?').run(k.project().id, j.id);
    }
    const waiting = k.job(k.ticket(p.id), { kind: 'guide', resource: 'other' });
    expect(scheduler.explain(waiting.id)).toBe('slot');
  });

  it('프로젝트당 머지 1개', async () => {
    const { k, scheduler } = await setup();
    const p = k.project();
    const m1 = k.job(k.ticket(p.id), { kind: 'merge', resource: 'other' });
    const m2 = k.job(k.ticket(p.id), { kind: 'merge_sub', resource: 'other' });
    const otherProject = k.project();
    const m3 = k.job(k.ticket(otherProject.id), { kind: 'merge', resource: 'other' });
    const r = scheduler.dispatchOnce();
    expect(r.started.map((j) => j.id).sort()).toEqual([m1.id, m3.id].sort());
    expect(r.blocked.get(m2.id)).toBe('merge_running');
  });

  it('claude_init은 그 프로젝트에서 단독 실행하고, 실행 중이면 다른 작업도 막는다', async () => {
    const { k, scheduler } = await setup();
    const p = k.project();
    const work = k.job(k.ticket(p.id));
    const initT = k.ticket(p.id, { type: 'setup', origin: 'system' });
    const init = k.job(initT, { kind: 'claude_init' });
    let r = scheduler.dispatchOnce();
    expect(r.started.map((j) => j.id)).toEqual([work.id]);
    expect(r.blocked.get(init.id)).toBe('project_exclusive');
    // work 종료 → init 시작 → 이후 작업은 대기
    const ex2 = await setup();
    const p2 = ex2.k.project();
    const initT2 = ex2.k.ticket(p2.id, { type: 'setup', origin: 'system' });
    const init2 = ex2.k.job(initT2, { kind: 'claude_init' });
    const work2 = ex2.k.job(ex2.k.ticket(p2.id));
    r = ex2.scheduler.dispatchOnce();
    expect(r.started.map((j) => j.id)).toEqual([init2.id]);
    expect(r.blocked.get(work2.id)).toBe('project_exclusive');
  });

  it('exclusiveTests=true인 프로젝트는 AI 작업 1개씩', async () => {
    const { k, scheduler } = await setup();
    const p = k.project();
    setSetting(k.repo, { scope: 'project', projectId: p.id }, 'exclusiveTests', true, null);
    const a = k.job(k.ticket(p.id));
    const b = k.job(k.ticket(p.id));
    const other = k.project();
    const c = k.job(k.ticket(other.id));
    const r = scheduler.dispatchOnce();
    // 5초 제한 때문에 AI는 1개만 시작한다. a 시작 후 b는 exclusive_tests보다 ai_rate가 먼저 보이지 않도록 시간을 민다.
    expect(r.started.map((j) => j.id)).toEqual([a.id]);
    nextAi(k);
    const r2 = scheduler.dispatchOnce();
    expect(r2.blocked.get(b.id)).toBe('exclusive_tests');
    expect(r2.started.map((j) => j.id)).toEqual([c.id]);
    // 전역 값도 읽는다
    const g = await setup();
    setSetting(g.k.repo, { scope: 'global' }, 'exclusiveTests', true, null);
    const gp = g.k.project();
    g.k.job(g.k.ticket(gp.id));
    const gb = g.k.job(g.k.ticket(gp.id));
    g.scheduler.dispatchOnce();
    nextAi(g.k);
    expect(g.scheduler.explain(gb.id)).toBe('exclusive_tests');
  });

  it('상위의 작업과 그 하위의 작업은 겹치지 않는다', async () => {
    const { k, scheduler } = await setup();
    const p = k.project();
    const parent = k.ticket(p.id);
    const child = k.ticket(p.id, { type: 'subtask', parentId: parent.id, planOrder: 1 });
    const parentJob = k.job(parent, { kind: 'impl_plan', persona: 'architect' });
    k.clock.advance(10);
    const childJob = k.job(child);
    let r = scheduler.dispatchOnce();
    expect(r.started.map((j) => j.id)).toEqual([parentJob.id]);
    expect(r.blocked.get(childJob.id)).toBe('family_running');

    // 반대로 하위가 실행 중이면 상위의 spec·plan·guide·merge는 대기
    const b = await setup();
    const bp = b.k.project();
    const par = b.k.ticket(bp.id);
    const ch = b.k.ticket(bp.id, { type: 'subtask', parentId: par.id, planOrder: 1 });
    const chJob = b.k.job(ch);
    const parGuide = b.k.job(par, { kind: 'guide', persona: 'tech_writer' });
    r = b.scheduler.dispatchOnce();
    expect(r.started.map((j) => j.id)).toEqual([chJob.id]);
    expect(r.blocked.get(parGuide.id)).toBe('family_running');
  });

  it('같은 상위의 하위 작업은 동시에 running이 되지 않고, 다른 상위의 하위는 동시에 배정된다', async () => {
    const { k, scheduler } = await setup();
    const p = k.project();
    const parA = k.ticket(p.id);
    const parB = k.ticket(p.id);
    const a1 = k.ticket(p.id, { type: 'subtask', parentId: parA.id, planOrder: 1 });
    const a2 = k.ticket(p.id, { type: 'subtask', parentId: parA.id, planOrder: 2 });
    const b1 = k.ticket(p.id, { type: 'subtask', parentId: parB.id, planOrder: 1 });
    const ja1 = k.job(a1);
    k.clock.advance(10);
    const ja2 = k.job(a2);
    k.clock.advance(10);
    const jb1 = k.job(b1);
    // (a) 훅 미주입이어도 같은 상위의 형제는 막힌다. (b) 다른 상위의 하위는 슬롯이 2라 함께 배정된다.
    const r = scheduler.dispatchOnce();
    expect(r.started.map((j) => j.id)).toEqual([ja1.id]);
    expect(r.blocked.get(ja2.id)).toBe('family_running');
    nextAi(k);
    expect(scheduler.explain(ja2.id)).toBe('family_running');
    const r2 = scheduler.dispatchOnce();
    expect(r2.started.map((j) => j.id)).toEqual([jb1.id]);
    expect(r2.blocked.get(ja2.id)).toBe('family_running');
  });

  it('같은 상위의 형제 하위 티켓은 merge_sub도 막는다', async () => {
    const { k, scheduler } = await setup();
    const p = k.project();
    const par = k.ticket(p.id);
    const c1 = k.ticket(p.id, { type: 'subtask', parentId: par.id, planOrder: 1 });
    const c2 = k.ticket(p.id, { type: 'subtask', parentId: par.id, planOrder: 2 });
    const j1 = k.job(c1);
    k.clock.advance(10);
    const m2 = k.job(c2, { kind: 'merge_sub' });
    const r = scheduler.dispatchOnce();
    // 어느 쪽이 먼저 배정되든 형제 작업은 하나만 running이다.
    expect(r.started).toHaveLength(1);
    const other = r.started[0]!.id === j1.id ? m2 : j1;
    expect(r.blocked.get(other.id)).toBe('family_running');
  });

  it('자가 장애 티켓은 동시에 1건(하위 포함)', async () => {
    const { k, scheduler } = await setup();
    const p = k.project();
    const inc1 = k.incident(p.id);
    const inc2 = k.incident(p.id);
    const sub1 = k.ticket(p.id, {
      type: 'subtask',
      parentId: inc1.id,
      planOrder: 1,
      origin: 'plan',
    });
    const j1 = k.job(inc1, { kind: 'analyze', persona: 'requirements_analyst' });
    k.clock.advance(10);
    const j2 = k.job(inc2, { kind: 'analyze', persona: 'requirements_analyst' });
    const js = k.job(sub1);
    const r = scheduler.dispatchOnce();
    expect(r.started.map((j) => j.id)).toEqual([j1.id]);
    expect(r.blocked.get(j2.id)).toBe('incident_running');
    nextAi(k);
    // j1 실행 중에 inc2(다른 장애)는 막히고, inc1의 하위는 상위 작업과 겹치지 않는 종류라 같은 장애로 계속 진행
    expect(scheduler.explain(j2.id)).toBe('incident_running');
    expect(scheduler.explain(js.id)).toBeNull();
  });

  it('dependsOn이 모두 done이어야 한다', async () => {
    const { k, scheduler } = await setup();
    const p = k.project();
    const pre = k.ticket(p.id);
    const post = k.ticket(p.id);
    addRelation(k.repo, post.id, pre.id, 'depends_on');
    const j = k.job(post);
    expect(scheduler.explain(j.id)).toBe('dependency');
    updateTicket(k.repo, pre.id, { status: 'done', resolution: 'completed' });
    expect(scheduler.explain(j.id)).toBeNull();
  });

  it('훅: 하위 착수 조건·외부 스크립트·자원 조건', async () => {
    const flags = { sub: false, ext: true, res: false };
    const { k, scheduler } = await setup({
      hooks: {
        subtaskMayStart: () => flags.sub,
        externalScriptBusy: () => flags.ext,
        resourcesAllow: () => flags.res,
      },
    });
    const p = k.project();
    const parent = k.ticket(p.id);
    const sub = k.ticket(p.id, { type: 'subtask', parentId: parent.id, planOrder: 1 });
    const sj = k.job(sub);
    const normal = k.job(k.ticket(p.id));
    expect(scheduler.explain(sj.id)).toBe('subtask_start');
    flags.sub = true;
    expect(scheduler.explain(sj.id)).toBe('external_script');
    expect(scheduler.explain(normal.id)).toBe('external_script');
    flags.ext = false;
    expect(scheduler.explain(normal.id)).toBe('resources');
    flags.res = true;
    expect(scheduler.explain(normal.id)).toBeNull();
  });

  it('정리 잠금이 있는 프로젝트는 배정을 보류한다', async () => {
    const { k, scheduler } = await setup();
    const p = k.project();
    const j = k.job(k.ticket(p.id));
    const run = startCleanupRun(k.repo, {
      triggerKind: 'auto',
      autoDelete: true,
      startFreeGb: 10,
      targetGb: 20,
    });
    acquireCleanupLock(k.repo, { projectId: p.id, path: '/work/x', runId: run.id });
    expect(scheduler.explain(j.id)).toBe('cleanup');
  });

  it('열린 한도 사건이 있으면 AI는 막고 빌드는 계속 배정한다', async () => {
    const { k, scheduler } = await setup();
    const p = k.project();
    const ai = k.job(k.ticket(p.id));
    const build = k.job(k.ticket(p.id), { kind: 'build', resource: 'build' });
    openLimitEvent(k.repo, { resumeAt: k.clock.now() + 3_600_000 });
    expect(scheduler.explain(ai.id)).toBe('limit');
    expect(scheduler.explain(build.id)).toBeNull();
  });

  it('빌드 슬롯(기본 1): 두 번째 빌드는 첫 빌드가 끝날 때까지 대기하고, 끝나면 이어 배정한다', async () => {
    const { k, ex, scheduler, buildSlots } = await setup();
    scheduler.start();
    const p = k.project();
    const b1 = k.job(k.ticket(p.id), { kind: 'build', resource: 'build' });
    const b2 = k.job(k.ticket(p.id), { kind: 'test', resource: 'build' });
    scheduler.dispatchOnce();
    expect(getJob(k.repo, b1.id)?.state).toBe('running');
    expect(buildSlots.used).toBe(1);
    expect(scheduler.explain(b2.id)).toBe('build_slot');
    ex.finish(b1.id, { status: 'succeeded' });
    await tick();
    expect(getJob(k.repo, b1.id)?.state).toBe('succeeded');
    expect(getJob(k.repo, b2.id)?.state).toBe('running');
    expect(buildSlots.used).toBe(1);
    scheduler.stop();
  });

  it('자원 일시정지 작업이 있으면 새 ai·build는 배정하지 않는다(실행 중인 것이 없으면 예외)', async () => {
    const { k, scheduler } = await setup();
    const p = k.project();
    const paused = k.job(k.ticket(p.id));
    k.h.sqlite
      .prepare(
        "UPDATE jobs SET state='waiting', wait_reason='resource', pause_cause='memory', paused_at=1 WHERE id=?",
      )
      .run(paused.id);
    const fresh = k.job(k.ticket(p.id));
    // 최소 1개 진행 보장: 실행 중인 ai·build가 없으면 새 작업을 허용
    expect(scheduler.explain(fresh.id)).toBeNull();
    scheduler.dispatchOnce();
    nextAi(k);
    const another = k.job(k.ticket(p.id));
    expect(scheduler.explain(another.id)).toBe('resource_paused');
    // 재개 대기(queued, 그룹 2) 작업이 있어도 마찬가지
    markJobWaiting(k.repo, paused.id, 'action');
    k.h.sqlite
      .prepare(
        "UPDATE jobs SET state='queued', wait_reason=NULL, pause_cause='load', paused_at=2 WHERE id=?",
      )
      .run(paused.id);
    expect(scheduler.explain(another.id)).toBe('resource_paused');
    expect(scheduler.explain(paused.id)).not.toBe('resource_paused');
  });

  it('우선순위·순서대로 배정하고, 막힌 후보는 건너뛴다', async () => {
    const { k, scheduler } = await setup();
    const p = k.project();
    const a = k.job(k.ticket(p.id, { priority: 'medium' }));
    k.clock.advance(1000);
    const b = k.job(k.ticket(p.id, { priority: 'low' }));
    k.clock.advance(1000);
    const c = k.job(k.ticket(p.id, { priority: 'urgent' }));
    expect(scheduler.dispatchOnce().started.map((j) => j.id)).toEqual([c.id]);
    nextAi(k);
    expect(scheduler.dispatchOnce().started.map((j) => j.id)).toEqual([a.id]);
    expect(getJob(k.repo, b.id)?.state).toBe('queued');
  });

  it('not_before_at이 지나기 전에는 후보가 아니다', async () => {
    const { k, scheduler } = await setup();
    const p = k.project();
    const j = k.job(k.ticket(p.id), { notBeforeAt: k.clock.now() + 60_000 });
    expect(scheduler.dispatchOnce().started).toEqual([]);
    expect(scheduler.explain(j.id)).toBeNull();
    k.clock.advance(60_000);
    expect(scheduler.dispatchOnce().started.map((x) => x.id)).toEqual([j.id]);
  });

  it('start/stop: 5초 주기로 배정하고 stop 뒤에는 배정하지 않는다', async () => {
    const { k, scheduler } = await setup();
    const p = k.project();
    scheduler.start();
    scheduler.start();
    expect(scheduler.isAssigning).toBe(true);
    const j = k.job(k.ticket(p.id));
    expect(getJob(k.repo, j.id)?.state).toBe('queued');
    k.clock.advance(5_000);
    expect(getJob(k.repo, j.id)?.state).toBe('running');
    scheduler.stop();
    const later = k.job(k.ticket(p.id));
    k.clock.advance(10_000);
    scheduler.trigger();
    await tick();
    expect(getJob(k.repo, later.id)?.state).toBe('queued');
  });

  it('trigger는 여러 번 불러도 한 번만 배정하고, 오류는 삼킨다', async () => {
    const { k, scheduler } = await setup();
    const p = k.project();
    scheduler.start();
    const j = k.job(k.ticket(p.id));
    scheduler.trigger();
    scheduler.trigger();
    await tick();
    expect(getJob(k.repo, j.id)?.state).toBe('running');
    scheduler.stop();
    // 오류 경로: DB를 닫은 뒤 주기 배정이 던져도 프로세스가 죽지 않는다
    const broken = await setup();
    broken.scheduler.start();
    broken.k.h.close();
    expect(() => broken.k.clock.advance(5_000)).not.toThrow();
    broken.scheduler.trigger();
    await tick();
    broken.scheduler.stop();
  });

  it('onStarted 훅 오류는 배정을 막지 않는다', async () => {
    const { k, scheduler } = await setup({
      hooks: {
        onStarted: () => {
          throw new Error('x');
        },
      },
    });
    const p = k.project();
    const j = k.job(k.ticket(p.id));
    expect(scheduler.dispatchOnce().started.map((x) => x.id)).toEqual([j.id]);
  });

  it('explain: 대기열에 없는 작업은 null', async () => {
    const { scheduler } = await setup();
    expect(scheduler.explain('nope')).toBeNull();
  });
});

interface Line {
  level: string;
  event: string;
  f: Record<string, unknown> | undefined;
}

describe('막힘 사유 로그와 티켓 상세 (Step 5)', () => {
  function recordingLog(): { log: ModuleLogger; lines: Line[] } {
    const lines: Line[] = [];
    const mk =
      (level: string) =>
      (event: string, _m: string, f?: Record<string, unknown>): void => {
        lines.push({ level, event, f });
      };
    return {
      lines,
      log: {
        fatal: mk('fatal'),
        error: mk('error'),
        warn: mk('warn'),
        info: mk('info'),
        debug: mk('debug'),
      },
    };
  }

  it('같은 사유가 반복되면 로그 1회, 사유가 바뀌면 다시 남긴다', async () => {
    const rec = recordingLog();
    const { k, scheduler } = await setup({ kinds: ['analyze'], log: rec.log });
    const p = k.project();
    const j = k.job(k.ticket(p.id));
    scheduler.dispatchOnce();
    scheduler.dispatchOnce();
    const blocked = () => rec.lines.filter((l) => l.event === 'queue.job_blocked');
    expect(blocked()).toHaveLength(1);
    expect(blocked()[0]).toMatchObject({
      level: 'warn',
      f: { jobId: j.id, reason: 'no_executor' },
    });
    setServerState(k.repo, 'dispatch_paused', { on: true });
    const j2 = k.job(k.ticket(p.id), { kind: 'analyze' });
    scheduler.dispatchOnce();
    expect(blocked().some((l) => l.f?.reason === 'dispatch_paused' && l.level === 'debug')).toBe(
      true,
    );
    expect(j2.id).toBeTruthy();
  });
});
