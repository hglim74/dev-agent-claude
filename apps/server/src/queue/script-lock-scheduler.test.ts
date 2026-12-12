import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { getJob } from '../db/repos/index.js';
import { JobRunner } from '../engine/job-runner.js';
import {
  FakeLockProbe,
  SCRIPT_LOCK_RELPATHS,
  ScriptLockManager,
  type HeldLock,
  type LockHolder,
} from '../engine/script-lock.js';
import { ManualExecutor, makeKit, nullLog, tick } from '../../test/harness/queue-kit.js';
import { BuildSlots, readConcurrencyLimits } from './limits.js';
import { Scheduler } from './scheduler.js';

class OkHolder implements LockHolder {
  async hold(): Promise<HeldLock | null> {
    return { release: () => {} };
  }
}

describe('스크립트 락과 스케줄러 (08 3.5절)', () => {
  it('스케줄러: 락이 잡혀 있으면 배정 0건·실패 횟수 없이 대기, 풀리면 배정 + 코멘트 훅 1회', async () => {
    const k = await makeKit();
    const p = k.project();
    const probe = new FakeLockProbe();
    const m = new ScriptLockManager({ probe, holder: new OkHolder() });
    const blockedNotes: string[] = [];
    const ex = new ManualExecutor();
    const runner = new JobRunner({ repo: k.repo, clock: k.clock, log: nullLog });
    runner.register('implement', ex);
    const scheduler = new Scheduler({
      repo: k.repo,
      clock: k.clock,
      log: nullLog,
      runner,
      buildSlots: new BuildSlots(() => readConcurrencyLimits(k.repo).maxConcurrentBuilds),
      limits: () => readConcurrencyLimits(k.repo),
      hooks: {
        externalScriptBusy: (pr) => m.externalBusy(pr.id, pr.folderPath),
        onStarted: (j) => void m.retain(j.projectId, '/work/' + p.slug),
        onFinished: (j) => void m.release(j.projectId),
        onExternalScriptBlocked: (j) => void blockedNotes.push(j.id),
      },
    });
    const job = k.job(k.ticket(p.id));
    probe.states.set(path.join(p.folderPath, SCRIPT_LOCK_RELPATHS[0]), 'busy');
    for (let i = 0; i < 3; i++) {
      const r = scheduler.dispatchOnce();
      expect(r.started).toEqual([]);
      expect(r.blocked.get(job.id)).toBe('external_script');
    }
    expect(blockedNotes).toEqual([job.id]);
    expect(getJob(k.repo, job.id)).toMatchObject({ state: 'queued', retryCount: 0 });
    probe.states.set(path.join(p.folderPath, SCRIPT_LOCK_RELPATHS[0]), 'free');
    expect(scheduler.dispatchOnce().started.map((j) => j.id)).toEqual([job.id]);
    ex.finish(job.id, { status: 'succeeded' });
    await tick();
    await tick();
    expect(m.refCount(p.id)).toBe(0);
  });
});
