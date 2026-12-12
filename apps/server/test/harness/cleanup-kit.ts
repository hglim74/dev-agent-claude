import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { FakeClock } from '../../src/adapters/host/clock.js';
import { FsDeleter } from '../../src/adapters/host/delete.js';
import type { DiskProbe } from '../../src/adapters/host/disk-probe.js';
import { FakeRootdClient } from '../../src/adapters/host/rootd-client.js';
import { SystemGitCli } from '../../src/adapters/git/index.js';
import { FakeLockProbe } from '../../src/adapters/process/flock.js';
import { FakeOpenPaths } from '../../src/cleanup/proc-open.js';
import { CleanupRunner } from '../../src/cleanup/runner.js';
import { GB, MS_DAY, type CleanupDeps } from '../../src/cleanup/types.js';
import {
  createProject,
  createUser,
  getCleanupRun,
  listCleanupRunItems,
  updateProjectStatus,
} from '../../src/db/repos/index.js';
import { EventBus } from '../../src/events/bus.js';
import { getTestRoot } from './test-root.js';
import { makeKit, nullLog } from './queue-kit.js';

// 디스크 정리 시험이 함께 쓰는 장면 도구(NB-5·6: 모든 파일은 시험 루트 아래).

let n = 0;
export const git = (cwd: string, ...a: string[]): string =>
  execFileSync(
    'git',
    ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...a],
    { encoding: 'utf8' },
  );

/** 항목을 만들고 트리 전체의 수정 시각을 `days`일 전(시험 시계 기준)으로 돌린다 */
export function age(clock: FakeClock, p: string, days: number): void {
  const t = new Date(clock.now() - days * MS_DAY);
  const walk = (x: string): void => {
    const st = fs.lstatSync(x);
    if (st.isDirectory()) for (const c of fs.readdirSync(x)) walk(path.join(x, c));
    if (st.isSymbolicLink()) fs.lutimesSync(x, t, t);
    else fs.utimesSync(x, t, t);
  };
  walk(p);
}
export const put = (p: string, content = 'x'): void => {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content);
};

/** 여유 공간(GB)을 시험이 함수로 정한다 */
export class FnDisk implements DiskProbe {
  constructor(public freeGb: () => number) {}
  freeBytes(): Promise<number> {
    return Promise.resolve(this.freeGb() * GB);
  }
}

export async function scene() {
  const kit = await makeKit(new FakeClock(Date.now()));
  const root = path.join(getTestRoot().root, `cleanup-int-${++n}`);
  const home = path.join(root, 'home');
  const dataRoot = path.join(root, 'data');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(dataRoot, { recursive: true });
  fs.writeFileSync(path.join(root, 'mountinfo'), '1 0 0:1 / / rw - ext4 /dev/x rw\n');
  const disk = new FnDisk(() => 1);
  const deleter = new FsDeleter();
  const rootd = new FakeRootdClient();
  const openPaths = new FakeOpenPaths();
  const locks = new FakeLockProbe();
  const bus = new EventBus({ now: () => kit.clock.now() });
  const deps: CleanupDeps = {
    repo: kit.repo,
    bus,
    clock: kit.clock,
    log: nullLog,
    env: {
      homeDir: home,
      dataRoot,
      releaseDir: path.join(home, 'apps', 'devserver'),
      tmpDirs: [path.join(root, 'tmp')],
      toolDirs: [],
      hostRoots: [],
      mountinfoPath: path.join(root, 'mountinfo'),
      procRoot: path.join(root, 'proc'),
      reserveBytes: 4096,
    },
    git: new SystemGitCli(),
    disk,
    deleter,
    rootd,
    lockProbe: locks,
    openPaths,
  };
  const runner = new CleanupRunner(deps);
  const mkProject = (slug: string, repoDir = true) => {
    const folder = path.join(home, 'project', slug);
    fs.mkdirSync(folder, { recursive: true });
    const p = createProject(kit.repo, {
      slug,
      ticketPrefix: slug.toUpperCase().slice(0, 4),
      name: slug,
      stack: 'node',
      folderPath: folder,
      createdVia: 'onboarding',
    });
    updateProjectStatus(kit.repo, p.id, 'active');
    kit.h.sqlite
      .prepare('UPDATE projects SET last_activity_at = ? WHERE id = ?')
      .run(kit.clock.now() - 30 * MS_DAY, p.id);
    if (repoDir) git(folder, 'init', '-q', '-b', 'main');
    return { ...p, folder };
  };
  const closeTicket = (projectId: string): string => {
    const t = kit.ticket(projectId);
    kit.h.sqlite
      .prepare(
        "UPDATE tickets SET status='done', resolution='completed', completed_at=? WHERE id=?",
      )
      .run(kit.clock.now() - 5 * MS_DAY, t.id);
    return t.id;
  };
  const admin = createUser(kit.repo, { username: 'admin', passwordHash: 'x' });
  const run = async (kind: 'auto' | 'manual' = 'manual') => {
    const r = await runner.startRun(kind);
    await runner.waitIdle();
    return {
      run: getCleanupRun(kit.repo, r.id)!,
      items: listCleanupRunItems(kit.repo, r.id),
    };
  };
  return {
    admin,
    kit,
    root,
    home,
    dataRoot,
    disk,
    deleter,
    rootd,
    openPaths,
    locks,
    deps,
    runner,
    mkProject,
    closeTicket,
    run,
    bus,
  };
}
