import path from 'node:path';
import type { HeldLock, LockHolder, LockProbe } from '../adapters/process/flock.js';

export { FakeLockProbe, FlockHolder, FlockProbe } from '../adapters/process/flock.js';
export type { HeldLock, LockHolder, LockProbe, LockState } from '../adapters/process/flock.js';

// 08 3.5절(FR-ENG-3, INH-29): 기존 Bash 스크립트와의 상호 배제. 프로젝트 폴더의 3개 락 파일을 `flock`으로 검사한다.
// - 배정 직전: 파일이 있고 서버가 잡지 않은 것이면 비차단 `flock -n`으로 확인, 외부가 잡고 있으면 그 프로젝트의 새 작업을 보류.
// - 작업 실행 중: 존재하는 락 파일을 `flock` 보조 프로세스로 잡는다(프로젝트 단위 참조 횟수).
// - 파일이 없으면 서버는 락 파일·폴더를 만들지 않는다(`flock`은 없는 파일을 만들므로 존재 확인이 먼저다).

export const SCRIPT_LOCK_RELPATHS = [
  '.claude-plan-logs/run_plan.lock',
  '.claude-spec-logs/generate_spec.lock',
  '.claude-loop-task-logs/loop_task.lock',
] as const;

export interface ScriptLockOptions {
  probe: LockProbe;
  holder: LockHolder;
  onError?(err: unknown, info: { projectId: string }): void;
}

interface ProjectHold {
  dir: string;
  count: number;
  held: Map<string, HeldLock>;
  chain: Promise<void>;
}

export class ScriptLockManager {
  private readonly projects = new Map<string, ProjectHold>();
  private readonly busy = new Set<string>();

  constructor(private readonly o: ScriptLockOptions) {}

  private files(dir: string): string[] {
    return SCRIPT_LOCK_RELPATHS.map((rel) => path.join(dir, rel));
  }

  /**
   * 배정 직전 확인: 외부 프로세스가 락을 잡고 있는가. 서버가 이미 잡은 파일은 건너뛴다.
   * 하나라도 잡혀 있으면 true(그 프로젝트의 새 작업 보류, 실패 횟수 없음).
   */
  externalBusy(projectId: string, dir: string): boolean {
    const mine = this.projects.get(projectId)?.held;
    let busy = false;
    for (const f of this.files(dir)) {
      if (mine?.has(f)) continue;
      if (this.o.probe.probe(f) === 'busy') {
        busy = true;
        break;
      }
    }
    if (busy) this.busy.add(projectId);
    else this.busy.delete(projectId);
    return busy;
  }

  /** 화면의 "외부 스크립트 실행 중" 표시용 */
  isExternalBusy(projectId: string): boolean {
    return this.busy.has(projectId);
  }

  /** 프로젝트의 참조 횟수. 첫 작업이 보조 프로세스로 락을 잡고, 이후에는 새로 생긴 락 파일만 더 잡는다. */
  retain(projectId: string, dir: string): Promise<void> {
    const p = this.entry(projectId, dir);
    p.count += 1;
    return this.enqueue(projectId, p, () => this.syncHolds(p));
  }

  /** 마지막 작업이 끝나거나 대기로 바뀌면 락을 놓는다. */
  release(projectId: string): Promise<void> {
    const p = this.projects.get(projectId);
    if (!p || p.count === 0) return Promise.resolve();
    p.count -= 1;
    if (p.count > 0) return p.chain;
    return this.enqueue(projectId, p, () => {
      for (const h of p.held.values()) h.release();
      p.held.clear();
    });
  }

  refCount(projectId: string): number {
    return this.projects.get(projectId)?.count ?? 0;
  }

  heldFiles(projectId: string): string[] {
    return [...(this.projects.get(projectId)?.held.keys() ?? [])];
  }

  /** 서버 종료: 모든 락을 놓는다. */
  async releaseAll(): Promise<void> {
    for (const [id, p] of this.projects) {
      p.count = 0;
      await this.enqueue(id, p, () => {
        for (const h of p.held.values()) h.release();
        p.held.clear();
      });
    }
  }

  private entry(projectId: string, dir: string): ProjectHold {
    let p = this.projects.get(projectId);
    if (!p) {
      p = { dir, count: 0, held: new Map(), chain: Promise.resolve() };
      this.projects.set(projectId, p);
    }
    p.dir = dir;
    return p;
  }

  private enqueue(
    projectId: string,
    p: ProjectHold,
    fn: () => void | Promise<void>,
  ): Promise<void> {
    p.chain = p.chain.then(fn).catch((err: unknown) => this.o.onError?.(err, { projectId }));
    return p.chain;
  }

  private async syncHolds(p: ProjectHold): Promise<void> {
    if (p.count === 0) return;
    for (const f of this.files(p.dir)) {
      if (p.held.has(f)) continue;
      if (this.o.probe.probe(f) === 'absent') continue; // 파일이 없으면 만들지 않는다.
      const lock = await this.o.holder.hold(f);
      // 외부가 먼저 잡았으면 실행 중인 서버 작업은 끊지 않고 새 작업만 대기한다.
      if (lock) p.held.set(f, lock);
    }
  }
}
