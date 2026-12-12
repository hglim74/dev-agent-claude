import { describe, expect, it } from 'vitest';
import type { SelfCheckInput, SelfCheckResult } from '../../src/adapters/sandbox/self-check.js';
import { BwrapRunner } from '../../src/adapters/sandbox/bwrap-runner.js';
import { getServerState, setServerState } from '../../src/db/repos/index.js';
import { JobRunner } from '../../src/engine/job-runner.js';
import { SandboxGate, SANDBOX_RECHECK_MS } from '../../src/engine/sandbox-gate.js';
import { BuildSlots, readConcurrencyLimits } from '../../src/queue/limits.js';
import { Scheduler } from '../../src/queue/scheduler.js';
import { ManualExecutor, makeKit, nullLog } from '../harness/queue-kit.js';

// TS-AUTHSB (ERR-AUTH-4): 샌드박스 자가 점검 실패 시 AI·빌드 배정 0건, 통과하면 재개. 샌드박스 없이 실행하지 않는다(SEC-22).

const input: SelfCheckInput = {
  runner: new BwrapRunner(),
  spec: { profile: 'P-AI', workDir: '/w/a', homeDir: '/home/u', env: {} },
  hidden: [],
};
const bad: SelfCheckResult = {
  ok: false,
  failures: ['~/.ssh'],
  reason: '샌드박스 자가 점검 실패: ~/.ssh',
};
const good: SelfCheckResult = { ok: true, failures: [], reason: null };

async function setup(results: (SelfCheckResult | Error)[]) {
  const k = await makeKit();
  const ex = new ManualExecutor();
  const runner = new JobRunner({ repo: k.repo, clock: k.clock, log: nullLog });
  for (const kind of ['analyze', 'implement', 'build', 'merge'] as const) runner.register(kind, ex);
  const scheduler = new Scheduler({
    repo: k.repo,
    clock: k.clock,
    log: nullLog,
    runner,
    buildSlots: new BuildSlots(() => readConcurrencyLimits(k.repo).maxConcurrentBuilds),
    limits: () => readConcurrencyLimits(k.repo),
  });
  const blocked: string[] = [];
  let cleared = 0;
  let calls = 0;
  const gate = new SandboxGate({
    repo: k.repo,
    clock: k.clock,
    buildCheck: () => input,
    check: async () => {
      const r = results[Math.min(calls++, results.length - 1)]!;
      if (r instanceof Error) throw r;
      return r;
    },
    onBlocked: (reason) => blocked.push(reason),
    onCleared: () => cleared++,
  });
  return { k, scheduler, gate, blocked, cleared: () => cleared, calls: () => calls };
}

describe('TS-AUTHSB: 샌드박스 자가 점검 게이트', () => {
  it('점검 실패 시 AI·빌드 작업이 배정되지 않고 알림은 한 번만 나간다', async () => {
    const { k, scheduler, gate, blocked } = await setup([bad]);
    const p = k.project();
    const ai = k.job(k.ticket(p.id));
    const build = k.job(k.ticket(p.id), { kind: 'build', resource: 'build' });
    await gate.check();
    await gate.check();
    expect(getServerState(k.repo, 'ai_blocked')?.value).toMatchObject({
      blocked: true,
      source: 'sandbox',
    });
    const r = scheduler.dispatchOnce();
    expect(r.started).toHaveLength(0);
    expect(r.blocked.get(ai.id)).toBe('ai_blocked');
    expect(r.blocked.get(build.id)).toBe('ai_blocked');
    expect(blocked).toEqual(['샌드박스 자가 점검 실패: ~/.ssh']);
  });

  it('차단 중에는 5분마다 다시 점검하고 통과하면 해제해 배정이 재개된다', async () => {
    const { k, scheduler, gate, cleared, calls } = await setup([bad, bad, good]);
    const ai = k.job(k.ticket(k.project().id));
    await gate.start();
    expect(calls()).toBe(1);
    k.clock.advance(SANDBOX_RECHECK_MS);
    await new Promise((r) => setImmediate(r));
    expect(calls()).toBe(2);
    expect(scheduler.explain(ai.id)).toBe('ai_blocked');
    k.clock.advance(SANDBOX_RECHECK_MS);
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    expect(calls()).toBe(3);
    expect(getServerState(k.repo, 'ai_blocked')).toBeUndefined();
    expect(cleared()).toBe(1);
    expect(scheduler.explain(ai.id)).toBeNull();
    gate.stop();
    expect(k.clock.pendingTimers).toBe(0);
  });

  it('통과 상태에서는 타이머를 걸지 않는다', async () => {
    const { k, gate } = await setup([good]);
    await gate.start();
    expect(k.clock.pendingTimers).toBe(0);
  });

  it('점검 중 예외도 실패(차단)로 처리한다', async () => {
    const { k, gate } = await setup([new Error('spawn 실패')]);
    const r = await gate.check();
    expect(r.ok).toBe(false);
    expect(getServerState(k.repo, 'ai_blocked')?.value).toMatchObject({ blocked: true });
  });

  it('다른 원인의 ai_blocked(예: claude 로그인)는 덮어쓰거나 해제하지 않는다', async () => {
    const { k, gate, blocked, cleared } = await setup([bad, good]);
    setServerState(k.repo, 'ai_blocked', { blocked: true, source: 'auth', reason: '로그인 필요' });
    await gate.check();
    expect(getServerState(k.repo, 'ai_blocked')?.value).toMatchObject({ source: 'auth' });
    await gate.check();
    expect(getServerState(k.repo, 'ai_blocked')?.value).toMatchObject({ source: 'auth' });
    expect(blocked).toEqual([]);
    expect(cleared()).toBe(0);
  });
});
