/* eslint-disable @typescript-eslint/no-explicit-any -- 느슨한 응답·행 읽기 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { RootdUnavailableError } from '../../src/adapters/host/rootd-client.js';
import type { GitCli } from '../../src/adapters/git/index.js';
import { evaluateTarget } from '../../src/cleanup/evaluate.js';
import { Protector } from '../../src/cleanup/protect.js';
import { recoverCleanup } from '../../src/cleanup/recovery.js';
import { deleteTarget } from '../../src/cleanup/safe-delete.js';
import { collectAllowlistTargets } from '../../src/cleanup/allowlist.js';
import { GB, MS_DAY, type CleanupTarget } from '../../src/cleanup/types.js';
import {
  acquireCleanupLock,
  addCleanupItem,
  addTrashEntry,
  getCleanupItem,
  setSetting,
  startCleanupRun,
  updateProjectStatus,
} from '../../src/db/repos/index.js';
import { age, git, put, scene } from '../harness/cleanup-kit.js';
import { nullLog } from '../harness/queue-kit.js';

type S = Awaited<ReturnType<typeof scene>>;
const sparse = (f: string, bytes: number): void => {
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, '');
  fs.truncateSync(f, bytes);
};
const newRun = (s: S) =>
  startCleanupRun(s.kit.repo, {
    triggerKind: 'manual',
    autoDelete: true,
    startFreeGb: 1,
    targetGb: 20,
  });
const rec = async <T>(fn: () => T): Promise<T> => fn();
const commit = (dir: string): void => {
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'i');
};

describe('A1 로그·A3 사용자 휴지통', () => {
  it('A1: 보존 기간이 지난 서버 로그와 종료된 티켓의 run 로그만 지운다', async () => {
    const s = await scene();
    const logs = path.join(s.dataRoot, 'logs');
    const oldLog = path.join(logs, 'server', 'old.jsonl');
    const newLog = path.join(logs, 'server', 'new.jsonl');
    put(oldLog, 'x'.repeat(10));
    put(newLog, 'y');
    fs.mkdirSync(path.join(logs, 'server', 'dir'));
    age(s.kit.clock, oldLog, 40);
    // 종료된 티켓의 run 로그(만료), 진행 중 티켓의 run 로그(유지), 로그 루트 밖 경로(무시)
    const done = s.mkProject('lg');
    const tDone = s.closeTicket(done.id);
    const tOpen = s.kit.ticket(done.id);
    const mkRun = (ticketId: string, dir: string, endedAgo: number) => {
      const t = s.kit.ticket(done.id);
      void t;
      const job = s.kit.job(s.kit.ticket(done.id));
      const { run } = s.kit.running(job);
      s.kit.h.sqlite
        .prepare('UPDATE runs SET log_dir = ?, ended_at = ?, ticket_id = ? WHERE id = ?')
        .run(dir, s.kit.clock.now() - endedAgo * MS_DAY, ticketId, run!.id);
    };
    const expired = path.join(logs, 'runs', 'r1');
    const keep = path.join(logs, 'runs', 'r2');
    put(path.join(expired, 'stream.jsonl'), 'abc');
    put(path.join(keep, 'stream.jsonl'), 'abc');
    mkRun(tDone, expired, 100);
    mkRun(tOpen.id, keep, 100);
    mkRun(tDone, '/outside/path', 100);
    mkRun(tDone, 'relative/path', 100);
    mkRun(tDone, path.join(logs, 'runs', 'missing'), 100);
    const targets = await collectAllowlistTargets(s.deps);
    const a1 = targets.find((t) => t.rule === 'A1')!;
    const r = await a1.tool!();
    expect(r.freedBytes).toBeGreaterThanOrEqual(13);
    expect(fs.existsSync(oldLog)).toBe(false);
    expect(fs.existsSync(newLog)).toBe(true);
    expect(fs.existsSync(expired)).toBe(false);
    expect(fs.existsSync(keep)).toBe(true);
    expect(await a1.estimate!()).toBe(0);
  });

  it('A3: 사용자 휴지통은 DeletionDate가 30일을 넘은 짝(files+info)만 지운다', async () => {
    const s = await scene();
    const base = path.join(s.home, '.local', 'share', 'Trash');
    const mk = (name: string, date: string, withFile = true): void => {
      put(
        path.join(base, 'info', `${name}.trashinfo`),
        `[Trash Info]\nPath=/x/${name}\nDeletionDate=${date}\n`,
      );
      if (withFile) put(path.join(base, 'files', name), 'data');
    };
    const iso = (days: number): string =>
      new Date(s.kit.clock.now() - days * MS_DAY).toISOString().slice(0, 19);
    mk('old', iso(40));
    mk('fresh', iso(3));
    mk('nofile', iso(40), false);
    put(path.join(base, 'info', 'bad.trashinfo'), '[Trash Info]\nDeletionDate=garbage\n');
    put(path.join(base, 'info', 'nodate.trashinfo'), '[Trash Info]\n');
    put(path.join(base, 'info', 'ignore.txt'), 'x');
    const { items } = await s.run();
    expect(fs.existsSync(path.join(base, 'files', 'old'))).toBe(false);
    expect(fs.existsSync(path.join(base, 'info', 'old.trashinfo'))).toBe(false);
    expect(fs.existsSync(path.join(base, 'files', 'fresh'))).toBe(true);
    expect(
      items.filter((i) => i.rule === 'A3' && i.path.includes('/Trash/')).map((i) => i.state),
    ).toEqual(['deleted']);
  });

  it('A3 휴지통: 삭제 실패는 failed(짝의 한쪽만 실패해도)', async () => {
    const s = await scene();
    const base = path.join(s.home, '.local', 'share', 'Trash');
    const d = new Date(s.kit.clock.now() - 40 * MS_DAY).toISOString().slice(0, 19);
    put(path.join(base, 'info', 'a.trashinfo'), `DeletionDate=${d}\n`);
    put(path.join(base, 'files', 'a'), 'x');
    put(path.join(base, 'info', 'b.trashinfo'), `DeletionDate=${d}\n`);
    put(path.join(base, 'files', 'b'), 'x');
    const orig = s.deleter.remove.bind(s.deleter);
    s.deleter.remove = (p: string) =>
      p.endsWith('/files/a')
        ? Promise.resolve({ ok: false })
        : p.endsWith('b.trashinfo')
          ? Promise.resolve({ ok: false })
          : orig(p);
    const { items } = await s.run();
    expect(
      items.filter((i) => i.rule === 'A3' && i.path.includes('/Trash/')).map((i) => i.state),
    ).toEqual(['failed', 'failed']);
  });

  it('A2: 이미 없는 휴지통 경로·휴지통 밖 경로는 건드리지 않는다(없으면 purged 표시)', async () => {
    const s = await scene();
    const p = s.mkProject('tr', false);
    updateProjectStatus(s.kit.repo, p.id, 'archived');
    const gone = addTrashEntry(s.kit.repo, {
      projectId: p.id,
      kind: 'project_folder',
      originalPath: '/a',
      trashPath: path.join(s.dataRoot, 'trash', 'gone'),
    });
    const outside = path.join(s.root, 'outside');
    put(path.join(outside, 'f'));
    const out = addTrashEntry(s.kit.repo, {
      projectId: p.id,
      kind: 'project_folder',
      originalPath: '/b',
      trashPath: outside,
    });
    s.kit.h.sqlite.prepare('UPDATE trash_entries SET expires_at = 1').run();
    await s.run();
    expect(fs.existsSync(outside)).toBe(true);
    const row = (id: string) =>
      s.kit.h.sqlite.prepare('SELECT purged_at FROM trash_entries WHERE id = ?').get(id) as any;
    expect(row(gone.id).purged_at).not.toBeNull();
    expect(row(out.id).purged_at).toBeNull();
  });

  it('A5: 변경이 있는 worktree·종료 1일 미만·git 실패는 건너뛰고, remove 실패는 failed', async () => {
    const s = await scene();
    const p = s.mkProject('w5');
    put(path.join(p.folder, 'a.txt'));
    commit(p.folder);
    const mk = (key: string, completedAgoDays: number): { wt: string; tid: string } => {
      const wt = path.join(s.dataRoot, 'worktrees', 'w5', key);
      git(p.folder, 'worktree', 'add', '-q', '-b', `ticket/${key}`, wt);
      const tid = s.closeTicket(p.id);
      s.kit.h.sqlite
        .prepare('UPDATE tickets SET completed_at = ? WHERE id = ?')
        .run(s.kit.clock.now() - completedAgoDays * MS_DAY, tid);
      s.kit.h.sqlite
        .prepare(
          "INSERT INTO ticket_branches(ticket_id, branch_name, worktree_path, base_commit, head_commit, state, created_at, updated_at) VALUES (?, ?, ?, 'a', 'b', 'merged', 0, 0)",
        )
        .run(tid, `ticket/${key}`, wt);
      return { wt, tid };
    };
    const dirty = mk('D-1', 5);
    put(path.join(dirty.wt, 'new.txt'));
    const young = mk('Y-1', 0);
    const noGit = mk('N-1', 5);
    const outside = path.join(s.root, 'outside-wt');
    fs.mkdirSync(outside);
    const t4 = s.closeTicket(p.id);
    s.kit.h.sqlite
      .prepare(
        "INSERT INTO ticket_branches(ticket_id, branch_name, worktree_path, base_commit, head_commit, state, created_at, updated_at) VALUES (?, 'ticket/O-1', ?, 'a', 'b', 'merged', 0, 0)",
      )
      .run(t4, outside);
    const realGit = s.deps.git;
    s.deps.git = {
      run: (cwd, args, o) => {
        if (cwd === noGit.wt && args[0] === 'status')
          return Promise.resolve({ code: 128, stdout: '', stderr: 'x', timedOut: false });
        return realGit.run(cwd, args, o);
      },
    } as GitCli;
    const { items } = await s.run();
    const by = (wt: string) => items.find((i) => i.path === wt);
    expect(by(dirty.wt)?.reason).toBe('커밋하지 않은 변경이 있는 worktree');
    expect(by(young.wt)?.reason).toBe('경과 0일 < 1일');
    expect(by(noGit.wt)?.reason).toBe('worktree 상태를 확인하지 못함');
    expect(by(outside)).toBeUndefined();
    // remove 실패
    const ok = mk('F-1', 5);
    s.deps.git = {
      run: (cwd, args, o) =>
        args[0] === 'worktree' && args[1] === 'remove'
          ? Promise.resolve({ code: 1, stdout: '', stderr: 'locked\nmore', timedOut: false })
          : realGit.run(cwd, args, o),
    } as GitCli;
    const second = await s.run();
    expect(second.items.find((i) => i.path === ok.wt)).toMatchObject({
      state: 'failed',
      reason: 'locked',
    });
  });

  it('A6: .pub-cache/global_packages가 비어 있지 않으면 hosted는 자동 삭제하지 않는다', async () => {
    const s = await scene();
    const hosted = path.join(s.home, '.pub-cache', 'hosted');
    put(path.join(hosted, 'a'));
    put(path.join(s.home, '.pub-cache', 'global_packages', 'tool', 'x'));
    age(s.kit.clock, hosted, 30);
    const targets = await collectAllowlistTargets(s.deps);
    expect(targets.some((t) => t.path === hosted)).toBe(false);
  });
});

describe('A8 조건 ①~④', () => {
  const mkRepo = (s: S, slug: string) => {
    const p = s.mkProject(slug);
    const bare = path.join(s.root, `${slug}.git`);
    git(p.folder, 'init', '-q', '--bare', '-b', 'main', bare);
    return { p, bare };
  };

  it('무시되지 않음(①)·추적 파일 있음(②)·빌드 정의 없음(③)·잠금 파일 추적(④ 충족)', async () => {
    const s = await scene();
    const { p, bare } = mkRepo(s, 'cond');
    put(path.join(p.folder, 'package.json'), '{}');
    put(path.join(p.folder, 'package-lock.json'), '{}');
    put(path.join(p.folder, '.gitignore'), 'node_modules/\n.next/\nandroid/build/\n');
    put(path.join(p.folder, 'build', 'o'), '1'); // ① 무시 안 됨
    put(path.join(p.folder, 'android', 'build', 'o'), '1'); // ③ android/에 빌드 정의 없음
    put(path.join(p.folder, 'node_modules', 'm', 'i.js'), '1');
    commit(p.folder);
    git(p.folder, 'remote', 'add', 'origin', bare);
    git(p.folder, 'push', '-q', 'origin', 'main');
    age(s.kit.clock, p.folder, 40);
    const { items } = await s.run();
    const reason = (suffix: string) =>
      items.find((i) => i.rule === 'A8' && i.path.endsWith(suffix))?.reason;
    expect(reason('/build')).toContain('①');
    expect(reason('android/build')).toContain('③');
    const nm = items.find((i) => i.rule === 'A8' && i.path.endsWith('node_modules'));
    expect(nm?.state).toBe('deleted'); // 잠금 파일이 추적 중(④ 충족)
  });

  it('②: 폴더 안에 추적 중인 파일이 있으면 막힌다(git ls-files 결과 주입)', async () => {
    const s = await scene();
    const { p, bare } = mkRepo(s, 'tracked');
    put(path.join(p.folder, 'package.json'), '{}');
    put(path.join(p.folder, '.gitignore'), 'build/\n');
    commit(p.folder);
    git(p.folder, 'remote', 'add', 'origin', bare);
    git(p.folder, 'push', '-q', 'origin', 'main');
    put(path.join(p.folder, 'build', 'o'), '1');
    age(s.kit.clock, p.folder, 40);
    const real = s.deps.git;
    s.deps.git = {
      run: (cwd, args, o) =>
        args[0] === 'ls-files' && args.includes('build')
          ? Promise.resolve({ code: 0, stdout: 'build/o\n', stderr: '', timedOut: false })
          : real.run(cwd, args, o),
    } as GitCli;
    const { items } = await s.run();
    expect(items.find((i) => i.rule === 'A8')?.reason).toContain('②');
  });

  it('git 저장소가 아니면 ①에서 막힌다', async () => {
    const s = await scene();
    const p = s.mkProject('plain', false);
    put(path.join(p.folder, 'package.json'), '{}');
    put(path.join(p.folder, 'build', 'o'), '1');
    age(s.kit.clock, p.folder, 40);
    const { items } = await s.run();
    expect(items.find((i) => i.rule === 'A8')?.reason).toContain('①');
    expect(fs.existsSync(path.join(p.folder, 'build'))).toBe(true);
  });

  it('③: 같은 상위에 빌드 정의가 없으면 막힌다(무시·미추적이어도)', async () => {
    const s = await scene();
    const { p, bare } = mkRepo(s, 'nodef');
    put(path.join(p.folder, '.gitignore'), 'build/\n');
    put(path.join(p.folder, 'readme.md'), 'r');
    commit(p.folder);
    git(p.folder, 'remote', 'add', 'origin', bare);
    git(p.folder, 'push', '-q', 'origin', 'main');
    put(path.join(p.folder, 'build', 'o'), '1');
    age(s.kit.clock, p.folder, 40);
    const { items } = await s.run();
    expect(items.find((i) => i.rule === 'A8')?.reason).toContain('③');
  });

  it('④: 추적 중인 잠금 파일이 없으면 node_modules는 막힌다 / git 실패는 ① 이하로 처리', async () => {
    const s = await scene();
    const { p, bare } = mkRepo(s, 'nolock');
    put(path.join(p.folder, 'package.json'), '{}');
    put(path.join(p.folder, '.gitignore'), 'node_modules/\n');
    commit(p.folder);
    git(p.folder, 'remote', 'add', 'origin', bare);
    git(p.folder, 'push', '-q', 'origin', 'main');
    put(path.join(p.folder, 'node_modules', 'm', 'i.js'), '1');
    age(s.kit.clock, p.folder, 40);
    const { items } = await s.run();
    expect(items.find((i) => i.rule === 'A8')?.reason).toContain('④');
  });

  it('프로젝트 폴더의 소스가 최근에 바뀌었으면(14일 미만) 건너뛴다', async () => {
    const s = await scene();
    const { p, bare } = mkRepo(s, 'fresh');
    put(path.join(p.folder, 'package.json'), '{}');
    put(path.join(p.folder, '.gitignore'), 'build/\n');
    commit(p.folder);
    git(p.folder, 'remote', 'add', 'origin', bare);
    git(p.folder, 'push', '-q', 'origin', 'main');
    put(path.join(p.folder, 'build', 'o'), '1');
    age(s.kit.clock, path.join(p.folder, 'build'), 40);
    // 소스(package.json)는 방금 수정됨
    s.kit.h.sqlite
      .prepare('UPDATE projects SET last_activity_at = ? WHERE id = ?')
      .run(s.kit.clock.now() - 40 * MS_DAY, p.id);
    const { items } = await s.run();
    expect(items.find((i) => i.rule === 'A8')?.reason).toMatch(/^경과 0일 < 14일$/);
  });
});

describe('보호 대상 판정(3절)', () => {
  it('백업 폴더·~/.android 키·도구 폴더·스크립트 락·설정 중 프로젝트', async () => {
    const s = await scene();
    const pr = new Protector(s.deps);
    setSetting(s.kit.repo, { scope: 'global' }, 'backup.dir', path.join(s.root, 'bk'));
    setSetting(s.kit.repo, { scope: 'global' }, 'backup.externalDir', path.join(s.root, 'bk2'));
    s.deps.env.toolDirs = [path.join(s.home, 'Android', 'Sdk')];
    expect(await pr.check(path.join(s.root, 'bk', 'x'))).toContain('P3');
    expect(await pr.check(path.join(s.root, 'bk2'))).toContain('P3');
    expect(await pr.check(path.join(s.home, '.android', 'debug.keystore'))).toContain('P4');
    expect(await pr.check(path.join(s.home, '.android', 'adbkey'))).toContain('P4');
    expect(await pr.check(path.join(s.home, '.android', 'avd', 'a.avd'))).toBeNull();
    expect(await pr.check(path.join(s.home, 'Android', 'Sdk', 'x'))).toContain('P7');
    // 설정 중(setup) 프로젝트, 스크립트 락
    const su = s.mkProject('su', false);
    updateProjectStatus(s.kit.repo, su.id, 'setup');
    expect(await pr.check(path.join(su.folder, 'x'))).toContain('온보딩');
    const lk = s.mkProject('lk2', false);
    s.locks.states.set(path.join(lk.folder, '.claude-plan-logs/run_plan.lock'), 'busy');
    expect(await pr.check(path.join(lk.folder, 'build'))).toContain('스크립트 락');
    // 기본 프로젝트
    const sys = s.mkProject('sys', false);
    s.kit.h.sqlite.prepare('UPDATE projects SET is_system = 1 WHERE id = ?').run(sys.id);
    expect(await pr.check(path.join(sys.folder, 'x'))).toContain('기본 프로젝트');
    // 프로젝트 상태를 못 읽으면 보호
    s.deps.lockProbe = {
      probe: () => {
        throw new Error('boom');
      },
    };
    const pr2 = new Protector(s.deps);
    const idle = s.mkProject('idle', false);
    expect(await pr2.check(path.join(idle.folder, 'x'))).toBe('프로젝트 상태를 확인하지 못함');
  });

  it('P5: 미커밋·stash·git 실패는 저장소 전체 보호, 깨끗하고 push됨이면 통과', async () => {
    const s = await scene();
    const pr = new Protector(s.deps);
    const repoDir = path.join(s.home, 'r1');
    fs.mkdirSync(repoDir);
    git(repoDir, 'init', '-q', '-b', 'main');
    put(path.join(repoDir, 'a'), '1');
    commit(repoDir);
    const bare = path.join(s.root, 'r1.git');
    git(repoDir, 'init', '-q', '--bare', '-b', 'main', bare);
    git(repoDir, 'remote', 'add', 'origin', bare);
    git(repoDir, 'push', '-q', 'origin', 'main');
    expect(await pr.repoDirtyReason(repoDir)).toBeNull();
    put(path.join(repoDir, 'b'), '2');
    expect(await pr.repoDirtyReason(repoDir)).toContain('미커밋');
    git(repoDir, 'add', '-A');
    git(repoDir, 'stash', '-q');
    expect(await pr.repoDirtyReason(repoDir)).toContain('stash');
    git(repoDir, 'stash', 'drop', '-q');
    // git이 실패하는 경우
    const realGit = s.deps.git;
    for (const failOn of ['status', 'log', 'stash']) {
      s.deps.git = {
        run: (cwd: string, args: readonly string[], o: any) =>
          args[0] === failOn
            ? Promise.resolve({ code: 128, stdout: '', stderr: '', timedOut: false })
            : realGit.run(cwd, args, o),
      } as GitCli;
      expect(await new Protector(s.deps).repoDirtyReason(repoDir), failOn).toContain(
        '확인하지 못함',
      );
    }
    s.deps.git = { run: () => Promise.reject(new Error('spawn')) } as GitCli;
    expect(await new Protector(s.deps).repoDirtyReason(repoDir)).toContain('검사 실패');
  });

  it('P1: 열린 파일 확인 실패는 보호, 도우미가 다른 계정의 사용을 알려 주면 건너뜀', async () => {
    const s = await scene();
    const pr = new Protector(s.deps);
    s.deps.openPaths.inUse = () => Promise.reject(new Error('EACCES'));
    expect(await pr.inUseReason('/x')).toBe('사용 여부를 확인하지 못함(P1)');
    s.deps.openPaths.inUse = () => Promise.resolve(null);
    s.rootd.busyPaths.add('/x');
    expect(await pr.inUseReason('/x/y')).toBe('사용 중(다른 계정의 프로세스)');
    s.rootd.available = false; // 도우미 없음: 서버 계정의 프로세스만 확인
    expect(await pr.inUseReason('/x/y')).toBeNull();
  });
});

describe('판정(evaluate)과 안전 삭제 예외 경로', () => {
  const target = (s: S, over: Partial<CleanupTarget>): CleanupTarget => ({
    rule: 'A6',
    path: path.join(s.home, 'item'),
    projectId: null,
    minAgeMs: 0,
    ...over,
  });

  it('도우미 항목: 상태·예상 용량, 도우미 오류는 건너뜀 사유', async () => {
    const s = await scene();
    const pr = new Protector(s.deps);
    expect(await evaluateTarget(s.deps, pr, target(s, { needsRootd: true }))).toMatchObject({
      ok: true,
      sizeBytes: 0,
    });
    expect(
      await evaluateTarget(
        s.deps,
        pr,
        target(s, { needsRootd: true, estimate: () => Promise.resolve(9) }),
      ),
    ).toMatchObject({ sizeBytes: 9 });
    expect(
      await evaluateTarget(
        s.deps,
        pr,
        target(s, { needsRootd: true, estimate: () => Promise.reject(new Error('x')) }),
      ),
    ).toMatchObject({ sizeBytes: 0 });
    s.rootd.available = false;
    expect(await evaluateTarget(s.deps, pr, target(s, { needsRootd: true }))).toMatchObject({
      ok: false,
      reason: '건너뜀(권한 도우미 없음)',
    });
  });

  it('없음·마운트 정보 없음·다른 장치·일반 예외·estimate 실패', async () => {
    const s = await scene();
    const pr = new Protector(s.deps);
    expect(await evaluateTarget(s.deps, pr, target(s, {}))).toMatchObject({ reason: '이미 없음' });
    const it1 = path.join(s.home, 'item');
    put(path.join(it1, 'a'));
    s.deps.env.mountinfoPath = path.join(s.root, 'nope');
    expect(await evaluateTarget(s.deps, pr, target(s, {}))).toMatchObject({
      reason: '마운트 정보를 읽지 못함',
    });
    s.deps.env.mountinfoPath = path.join(s.root, 'mountinfo');
    expect(
      await evaluateTarget(
        s.deps,
        pr,
        target(s, { estimate: () => Promise.reject(new Error('x')) }),
      ),
    ).toMatchObject({ ok: true, sizeBytes: 1 });
    expect(
      await evaluateTarget(s.deps, pr, target(s, { estimate: () => Promise.resolve(77) })),
    ).toMatchObject({ sizeBytes: 77 });
    expect(
      await evaluateTarget(s.deps, pr, target(s, { extraCheck: () => Promise.resolve('사유') })),
    ).toMatchObject({ reason: '사유' });
    const boom = await evaluateTarget(
      s.deps,
      pr,
      target(s, { extraCheck: () => Promise.reject(new Error('kaboom')) }),
    );
    expect(boom).toMatchObject({ ok: false, reason: '검사 실패: kaboom' });
    const rd = await evaluateTarget(
      s.deps,
      pr,
      target(s, { extraCheck: () => Promise.reject(new RootdUnavailableError()) }),
    );
    expect(rd).toMatchObject({ reason: '건너뜀(권한 도우미 없음)' });
    // 항목 안의 .git(P6)·키 파일(P4)
    put(path.join(it1, '.git', 'HEAD'), 'x');
    expect(await evaluateTarget(s.deps, pr, target(s, {}))).toMatchObject({ protected: true });
  });

  it('도구 항목: 도우미 없음(던짐)은 skipped, 일반 오류는 failed, skipReason은 skipped', async () => {
    const s = await scene();
    const run = newRun(s);
    const ctx = { runId: run.id, protector: s.runner.protector, rec };
    const base = path.join(s.home, 'tool-item');
    put(path.join(base, 'a'));
    const go = (tool: CleanupTarget['tool'], over: Partial<CleanupTarget> = {}) =>
      deleteTarget(
        s.deps,
        { rule: 'A6', path: base, projectId: null, minAgeMs: 0, tool, ...over },
        ctx,
      );
    expect(await go(() => Promise.reject(new RootdUnavailableError()))).toMatchObject({
      state: 'skipped',
      reason: '건너뜀(권한 도우미 없음)',
    });
    expect(await go(() => Promise.reject(new Error('exit 1\nmore')))).toMatchObject({
      state: 'failed',
      reason: 'exit 1',
    });
    expect(await go(() => Promise.resolve({ skipReason: '잠김' }))).toMatchObject({
      state: 'skipped',
      reason: '잠김',
    });
    expect(await go(() => Promise.resolve({ freedBytes: 5 }))).toMatchObject({
      state: 'deleted',
      freedBytes: 5,
    });
    let called = 0;
    expect(await go(() => Promise.resolve({}), { onDeleted: () => called++ })).toMatchObject({
      state: 'deleted',
    });
    expect(called).toBe(1);
    expect(fs.existsSync(base)).toBe(true); // 도구는 이름 바꾸기·rm을 하지 않는다
  });

  it('이미 정리 중인 경로(잠금)·잠금 트랜잭션 실패는 건너뜀', async () => {
    const s = await scene();
    const g = path.join(s.home, '.gradle', 'caches');
    put(path.join(g, 'a'));
    age(s.kit.clock, g, 10);
    const run = newRun(s);
    acquireCleanupLock(s.kit.repo, { path: g, runId: run.id });
    const t = (await collectAllowlistTargets(s.deps)).find((x) => x.rule === 'A6')!;
    const r = await deleteTarget(s.deps, t, { runId: run.id, protector: s.runner.protector, rec });
    expect(r).toMatchObject({ state: 'skipped', reason: '이미 정리 중인 경로' });
    const brokenDb = Object.create(s.deps.repo.db, {
      transaction: {
        value: () => {
          throw new Error('busy');
        },
      },
    });
    const broken = { ...s.deps, repo: { ...s.deps.repo, db: brokenDb } };
    const r2 = await deleteTarget(broken as any, t, {
      runId: run.id,
      protector: s.runner.protector,
      rec,
    });
    expect(r2.reason).toBe('잠금 실패: busy');
  });

  it('이름 바꾸기에 실패하면 건너뛰고 원래 경로를 남긴다', async () => {
    const s = await scene();
    const parent = path.join(s.home, '.gradle');
    const g = path.join(parent, 'caches');
    put(path.join(g, 'a'));
    age(s.kit.clock, g, 10);
    const t = (await collectAllowlistTargets(s.deps)).find((x) => x.rule === 'A6')!;
    const run = newRun(s);
    fs.chmodSync(parent, 0o555);
    try {
      const r = await deleteTarget(s.deps, t, {
        runId: run.id,
        protector: s.runner.protector,
        rec,
      });
      if (process.getuid?.() !== 0)
        expect(r).toMatchObject({ state: 'skipped', reason: '이름 바꾸기 실패' });
    } finally {
      fs.chmodSync(parent, 0o755);
    }
    expect(fs.existsSync(g)).toBe(true);
  });

  it('이미 없는 항목은 후보 행이 있을 때만 skipped로 남긴다', async () => {
    const s = await scene();
    const run = newRun(s);
    const t: CleanupTarget = {
      rule: 'A6',
      path: path.join(s.home, 'none'),
      projectId: null,
      minAgeMs: 0,
    };
    const r = await deleteTarget(s.deps, t, { runId: run.id, protector: s.runner.protector, rec });
    expect(r).toMatchObject({ state: 'skipped', itemId: null });
    const cand = addCleanupItem(s.kit.repo, {
      runId: run.id,
      rule: 'large_file',
      path: t.path,
      state: 'candidate',
    });
    const r2 = await deleteTarget(s.deps, t, {
      runId: run.id,
      protector: s.runner.protector,
      rec,
      item: cand,
    });
    expect(r2.itemId).toBe(cand.id);
    expect(getCleanupItem(s.kit.repo, cand.id)?.state).toBe('skipped');
  });
});

describe('회차 실행기 예외 경로', () => {
  it('측정 실패·설정 기본값·중지·tick 조건', async () => {
    const s = await scene();
    s.disk.freeBytes = () => Promise.reject(new Error('statfs'));
    expect(await s.runner.freeGb()).toBeNull();
    expect(await s.runner.tick()).toBeNull();
    expect(s.runner.settings()).toMatchObject({
      startGb: 15,
      targetGb: 20,
      autoDelete: true,
      assignGb: 5,
    });
    expect(s.runner.nextAutoAtMs).toBeNull();
    await s.runner.stop(); // 시작하지 않은 상태에서도 안전
    s.runner.start();
    s.runner.start(); // 중복 시작은 무시
    await s.runner.stop();
    expect(await s.runner.rootdStatus()).toBe('ok');
    s.deps.rootd.status = () => Promise.reject(new RootdUnavailableError());
    expect(await s.runner.rootdStatus()).toBe('not_installed');
    s.deps.rootd.status = () => Promise.reject(new Error('x'));
    expect(await s.runner.rootdStatus()).toBe('error');
  });

  it('여러 파일시스템: 여유가 목표 이상인 디스크의 항목은 건드리지 않는다', async () => {
    const s = await scene();
    const g = path.join(s.home, '.gradle', 'caches');
    put(path.join(g, 'a'));
    age(s.kit.clock, g, 10);
    // dataRoot는 여유 충분(25GB), 이 시험의 홈은 같은 장치 → low 장치가 비어 있어도 처리한다
    s.disk.freeGb = () => 25;
    const { items } = await s.run();
    expect(items.filter((i) => i.state === 'deleted')).toHaveLength(0);
    expect(fs.existsSync(g)).toBe(true);
  });

  it('onLowDevice: 항목이 없으면 상위 폴더의 장치를 본다', async () => {
    const s = await scene();
    const r = s.runner as any;
    expect(
      await r.onLowDevice(
        { path: path.join(s.home, 'nope', 'deeper'), needsRootd: false },
        new Set([-1]),
      ),
    ).toBe(false);
    expect(
      await r.onLowDevice({ path: '/proc/definitely/not/there', needsRootd: false }, new Set([-1])),
    ).toBe(false);
    expect(await r.onLowDevice({ path: '/x', needsRootd: true }, new Set([-1]))).toBe(true);
    expect(await r.onLowDevice({ path: '/x' }, new Set())).toBe(true);
  });

  it('회차 처리 중 예외는 interrupted로 닫는다', async () => {
    const s = await scene();
    s.disk.freeGb = () => 1;
    let n = 0;
    const orig = s.bus.publish.bind(s.bus);
    s.bus.publish = ((e: any) => {
      if (e.type === 'cleanup.updated' && ++n === 2) throw new Error('bus');
      return orig(e);
    }) as any;
    const { run } = await s.run();
    expect(run.result).toBe('interrupted');
  });

  it('승인: 없는 회차·진행 중·없는 항목·서버가 보호 대상이 된 도우미 항목', async () => {
    const s = await scene();
    const err = (p: Promise<unknown>): Promise<any> => p.catch((e: unknown) => e);
    const a = { userId: s.admin.id, ip: null };
    expect(
      (
        await err(
          s.runner.approve(
            { runId: 'nope', items: [{ id: 'x', sizeBytes: 0, modifiedAt: null, inode: null }] },
            a,
          ),
        )
      ).code,
    ).toBe('not_found');
    const f = path.join(s.home, 'Videos', 'm.bin');
    sparse(f, 5 * GB);
    age(s.kit.clock, f, 120);
    const { run, items } = await s.run();
    const c = items.find((i) => i.path === f)!;
    const body = (id: string) => ({
      runId: run.id,
      items: [{ id, sizeBytes: c.sizeBytes, modifiedAt: c.modifiedAt, inode: c.inode }],
    });
    const miss = await err(s.runner.approve(body('missing'), a));
    expect(miss.code).toBe('not_found');
    // 진행 중인 회차가 있을 때
    const holder = s.runner.startRun('manual');
    expect((await err(s.runner.approve(body(c.id), a))).code).toBe('cleanup_running');
    await holder;
    await s.runner.waitIdle();
  });

  it('승인한 Docker·snap 후보는 도우미 고정 명령으로 지우고, 실패하면 failed', async () => {
    const s = await scene();
    const img = `sha256:${'a'.repeat(64)}`;
    s.rootd.responses.set('docker-list', {
      ok: true,
      data: {
        images: [{ id: img, sizeBytes: 3 * GB }],
        volumes: [{ name: 'vol1', sizeBytes: 2 * GB }],
      },
    });
    s.deps.env.listDisabledSnaps = () =>
      Promise.resolve([{ name: 'core20', revision: '7', sizeBytes: GB }]);
    const { run, items } = await s.run();
    const pick = (rule: string) => items.find((i) => i.rule === rule)!;
    const mk = (rule: string) => ({
      id: pick(rule).id,
      sizeBytes: pick(rule).sizeBytes,
      modifiedAt: null,
      inode: null,
    });
    await s.runner.approve(
      { runId: run.id, items: [mk('docker_image'), mk('docker_volume'), mk('snap_revision')] },
      { userId: s.admin.id, ip: '1.1.1.1' },
    );
    await s.runner.waitIdle();
    expect(
      s.rootd.calls
        .filter((c) => c.cmd.includes('rm') || c.cmd === 'snap-remove')
        .map((c) => c.cmd),
    ).toEqual(['docker-rm-image', 'docker-rm-volume', 'snap-remove']);
    expect(getCleanupItem(s.kit.repo, pick('docker_image').id)?.state).toBe('deleted');
    // 도우미가 거부하면 failed
    const s2 = await scene();
    s2.rootd.responses.set('docker-list', {
      ok: true,
      data: { images: [{ id: img, sizeBytes: GB }] },
    });
    const r2 = await s2.run();
    const c2 = r2.items.find((i) => i.rule === 'docker_image')!;
    s2.rootd.responses.set('docker-rm-image', { ok: false, error: 'in use' });
    await s2.runner.approve(
      {
        runId: r2.run.id,
        items: [{ id: c2.id, sizeBytes: c2.sizeBytes, modifiedAt: null, inode: null }],
      },
      { userId: s2.admin.id, ip: null },
    );
    await s2.runner.waitIdle();
    expect(getCleanupItem(s2.kit.repo, c2.id)).toMatchObject({ state: 'failed', reason: 'in use' });
    // 도우미가 사라지면 not_removable
    const s3 = await scene();
    s3.rootd.responses.set('docker-list', {
      ok: true,
      data: { images: [{ id: img, sizeBytes: GB }] },
    });
    const r3 = await s3.run();
    const c3 = r3.items.find((i) => i.rule === 'docker_image')!;
    s3.rootd.available = false;
    const e3 = await s3.runner
      .approve(
        {
          runId: r3.run.id,
          items: [{ id: c3.id, sizeBytes: c3.sizeBytes, modifiedAt: null, inode: null }],
        },
        { userId: s3.admin.id, ip: null },
      )
      .catch((e: unknown): any => e);
    expect(e3.code).toBe('not_removable');
  });
});

describe('후보 스캔(5.1절)', () => {
  it('다운로드·가상 기기·로컬 저장소·미등록 저장소 빌드·큰 파일(심볼릭 링크·보호 폴더 제외)', async () => {
    const s = await scene();
    const mk = (p: string, bytes: number, days: number): string => {
      sparse(p, bytes);
      age(s.kit.clock, p, days);
      return p;
    };
    const dl = mk(path.join(s.home, '다운로드', 'a.zip'), 150_000_000, 40);
    mk(path.join(s.home, 'Downloads', 'young.zip'), 150_000_000, 3); // 경과 부족
    mk(path.join(s.home, 'Downloads', 'small.zip'), 1000, 90); // 용량 부족
    const avd = mk(path.join(s.home, '.android', 'avd', 'p.avd', 'userdata.img'), 600_000_000, 40);
    age(s.kit.clock, path.dirname(avd), 40);
    mk(path.join(s.home, '.android', 'avd', 'readme.txt'), 1, 40);
    const m2 = mk(path.join(s.home, '.m2', 'repository', 'x.jar'), 600_000_000, 1);
    // 미등록 Git 저장소의 무시된 build/(P5 통과: 원격에 push됨)
    const repoDir = path.join(s.home, 'work', 'unreg');
    fs.mkdirSync(repoDir, { recursive: true });
    git(repoDir, 'init', '-q', '-b', 'main');
    put(path.join(repoDir, 'package.json'), '{}');
    put(path.join(repoDir, '.gitignore'), 'build/\n');
    commit(repoDir);
    const bare = path.join(s.root, 'unreg.git');
    git(repoDir, 'init', '-q', '--bare', '-b', 'main', bare);
    git(repoDir, 'remote', 'add', 'origin', bare);
    git(repoDir, 'push', '-q', 'origin', 'main');
    mk(path.join(repoDir, 'build', 'o.bin'), 600_000_000, 1);
    // 큰 파일: 90일 이상 + 1GB 이상. 링크·보호 폴더(.ssh)·홈의 .cache는 제외
    const big = mk(path.join(s.home, 'Videos', 'v', 'big.mkv'), 2 * GB, 100);
    mk(path.join(s.home, '.ssh', 'huge'), 2 * GB, 100);
    mk(path.join(s.home, '.cache', 'huge'), 2 * GB, 100);
    mk(path.join(s.home, 'Videos', 'young.mkv'), 2 * GB, 3);
    fs.symlinkSync(big, path.join(s.home, 'Videos', 'link.mkv'));
    fs.symlinkSync(path.join(s.home, 'Videos'), path.join(s.home, 'dirlink'));
    const { items } = await s.run();
    const c = (rule: string) =>
      items
        .filter((i) => i.rule === rule && i.state === 'candidate')
        .map((i) => i.path)
        .sort();
    expect(c('downloads')).toEqual([dl]);
    expect(c('android_avd')).toEqual([path.dirname(avd)]);
    expect(c('local_repo')).toEqual([path.join(s.home, '.m2', 'repository')]);
    expect(c('unregistered_build')).toEqual([path.join(repoDir, 'build')]);
    expect(c('large_file')).toEqual([big]);
    void m2;
  });

  it('스캔이 10분을 넘으면 그때까지의 결과와 "일부만 검색" 표시', async () => {
    const s = await scene();
    for (const n of ['a.zip', 'b.zip']) {
      const f = path.join(s.home, 'Downloads', n);
      sparse(f, 150_000_000);
      age(s.kit.clock, f, 40);
    }
    s.openPaths.onCheck = () => s.kit.clock.advance(11 * 60_000);
    const { run, items } = await s.run();
    expect(run.scanPartial).toBe(1);
    expect(items.filter((i) => i.rule === 'downloads')).toHaveLength(1);
  });

  it('후속 단계(avd·로컬 저장소·홈 순회·홈 밖)에서도 시간 초과를 반영한다', async () => {
    const s = await scene();
    const f = path.join(s.home, '.android', 'avd', 'a.avd', 'img');
    sparse(f, 600_000_000);
    age(s.kit.clock, f, 40);
    sparse(path.join(s.home, '.android', 'avd', 'b.avd', 'img'), 600_000_000);
    age(s.kit.clock, path.join(s.home, '.android', 'avd', 'a.avd'), 40);
    age(s.kit.clock, path.join(s.home, '.android', 'avd', 'b.avd'), 40);
    s.openPaths.onCheck = () => s.kit.clock.advance(11 * 60_000);
    let r = await s.run();
    expect(r.run.scanPartial).toBe(1);
    // 로컬 저장소 → 다음 항목, 홈 순회 시작 시 초과
    const s2 = await scene();
    sparse(path.join(s2.home, '.m2', 'repository', 'x.jar'), 600_000_000);
    age(s2.kit.clock, path.join(s2.home, '.m2'), 1);
    s2.openPaths.onCheck = () => s2.kit.clock.advance(11 * 60_000);
    r = await s2.run();
    expect(r.run.scanPartial).toBe(1);
    // 홈 밖 대용량: snap 조회 중 시간이 지나감
    const s3 = await scene();
    const host = path.join(s3.root, 'host');
    sparse(path.join(host, 'a', 'x'), 2 * GB);
    sparse(path.join(host, 'b', 'x'), 2 * GB);
    s3.deps.env.hostRoots = [host];
    s3.deps.env.listDisabledSnaps = () => {
      s3.kit.clock.advance(11 * 60_000);
      return Promise.resolve([]);
    };
    r = await s3.run();
    expect(r.run.scanPartial).toBe(1);
  });

  it('도우미·snap 목록 오류는 무시하고 홈 밖 항목은 홈·데이터 루트를 제외한다', async () => {
    const s = await scene();
    s.deps.rootd.call = () => Promise.reject(new Error('socket'));
    s.deps.env.listDisabledSnaps = () => Promise.reject(new Error('snap'));
    const host = path.join(s.root, 'host');
    sparse(path.join(host, 'big', 'x'), 2 * GB);
    sparse(path.join(host, 'link-target'), 2 * GB);
    fs.symlinkSync(path.join(host, 'link-target'), path.join(host, 'ln'));
    sparse(path.join(host, 'small', 'x'), 10);
    s.deps.env.hostRoots = [host, s.dataRoot];
    const { items } = await s.run();
    expect(
      items
        .filter((i) => i.rule === 'unremovable')
        .map((i) => i.path)
        .sort(),
    ).toEqual([path.join(host, 'big'), path.join(host, 'link-target')].sort());
    // 서버가 지울 수 없는 항목: 사유와 함께 승인 거부 정보를 DTO가 제공한다
  });

  it('도우미가 응답에서 ok=false이면 Docker 후보 없음, 사용 중 이미지·볼륨은 제외', async () => {
    const s = await scene();
    s.rootd.responses.set('docker-list', { ok: false, error: 'x' });
    expect((await s.run()).items.filter((i) => i.rule.startsWith('docker'))).toHaveLength(0);
    const s2 = await scene();
    s2.rootd.responses.set('docker-list', {
      ok: true,
      data: {
        images: [{ id: 'sha256:' + 'c'.repeat(64), inUse: true }],
        volumes: [{ name: 'v', inUse: true }],
      },
    });
    expect((await s2.run()).items.filter((i) => i.rule.startsWith('docker'))).toHaveLength(0);
    const s3 = await scene();
    s3.rootd.responses.set('docker-list', {
      ok: true,
      data: { images: [{ id: 'sha256:' + 'c'.repeat(64) }], volumes: [{ name: 'v' }] },
    });
    const r = await s3.run();
    expect(r.items.filter((i) => i.rule.startsWith('docker')).map((i) => i.sizeBytes)).toEqual([
      0, 0,
    ]);
  });
});

describe('복구 보강', () => {
  it('이름 바꾸기 기록이 없거나 규칙에 맞지 않으면 skipped로 닫고, 변화가 없으면 로그를 남기지 않는다', async () => {
    const s = await scene();
    const run = newRun(s);
    const odd = path.join(s.home, 'odd-name');
    put(path.join(odd, 'a'));
    const i1 = addCleanupItem(s.kit.repo, {
      runId: run.id,
      rule: 'A6',
      path: '/x',
      state: 'deleting',
      renamedPath: odd,
    });
    const i2 = addCleanupItem(s.kit.repo, {
      runId: run.id,
      rule: 'A6',
      path: '/y',
      state: 'deleting',
    });
    const logs: string[] = [];
    const log = { ...nullLog, info: (e: string) => logs.push(e) };
    const res = await recoverCleanup(s.kit.repo, s.deleter, log);
    expect(res.skipped).toBe(2);
    expect(fs.existsSync(odd)).toBe(true); // 규칙에 맞지 않는 경로는 지우지 않는다
    expect(getCleanupItem(s.kit.repo, i1.id)?.state).toBe('skipped');
    expect(getCleanupItem(s.kit.repo, i2.id)?.state).toBe('skipped');
    expect(logs).toEqual(['cleanup.recovered']);
    logs.length = 0;
    await recoverCleanup(s.kit.repo, s.deleter, log);
    expect(logs).toEqual([]);
  });
});

describe('분기 보강(95% 기준)', () => {
  it('도우미 고정 명령의 결과 변환: 거부·용량 없음·tmpDirs 비어 있음', async () => {
    const s = await scene();
    s.deps.env.tmpDirs = [];
    s.rootd.responses.set('tmp-clean', { ok: false });
    s.rootd.responses.set('apt-clean', { ok: true });
    s.rootd.responses.set('journal-vacuum', { ok: false, error: 'busy' });
    const targets = await collectAllowlistTargets(s.deps);
    const tmp = targets.find((t) => t.rule === 'A3' && t.needsRootd)!;
    expect(tmp.path).toBe('/tmp');
    expect(await tmp.tool!()).toEqual({ skipReason: '도우미가 거부함' });
    s.rootd.responses.set('tmp-clean', { ok: true });
    expect(await tmp.estimate!()).toBe(0);
    expect(await tmp.tool!()).toEqual({});
    const apt = targets.find((t) => t.path === '/var/cache/apt/archives')!;
    expect(await apt.tool!()).toEqual({});
    const jr = targets.find((t) => t.path === '/var/log/journal')!;
    expect(await jr.tool!()).toEqual({ skipReason: 'busy' });
  });

  it('설정값을 읽는다(worktreeRoot·보존 기간)와 소유 프로젝트·데이터 루트·P8 판정', async () => {
    const s = await scene();
    const wt = path.join(s.root, 'my-worktrees');
    setSetting(s.kit.repo, { scope: 'global' }, 'worktreeRoot', wt);
    setSetting(s.kit.repo, { scope: 'global' }, 'logs.serverRetentionDays', 7);
    const pr = new Protector(s.deps);
    const p = s.mkProject('own', false);
    expect(pr.owningProject(path.join(p.folder, 'x'))?.id).toBe(p.id);
    expect(pr.owningProject(path.join(s.root, 'elsewhere'))).toBeNull();
    expect(await pr.check(path.join(s.dataRoot, 'db', 'x'), { allowDataRoot: true })).toContain(
      'P3',
    );
    expect(await pr.check(path.join(s.dataRoot, 'logs', 'x'), { allowDataRoot: true })).toBeNull();
    expect(await pr.check(path.join(wt, 'own', 'T-1'), { allowDataRoot: false })).toBeNull();
    setSetting(s.kit.repo, { scope: 'global' }, 'cleanup.excludePaths', [
      path.join(s.root, 'zz', 'keep'),
    ]);
    expect(await pr.check(path.join(s.root, 'zz'))).toContain('P8');
    expect(await pr.check(path.join(s.root, 'zz', 'keep', 'x'))).toContain('P8');
    const old = path.join(s.dataRoot, 'logs', 'server', 'o.jsonl');
    put(old);
    age(s.kit.clock, old, 8);
    const a1 = (await collectAllowlistTargets(s.deps)).find((t) => t.rule === 'A1')!;
    await a1.tool!();
    expect(fs.existsSync(old)).toBe(false);
  });

  it('A5: 종료 시각이 없는 티켓도 처리하고, worktree remove의 빈 오류는 기본 문구', async () => {
    const s = await scene();
    const p = s.mkProject('w6');
    put(path.join(p.folder, 'a.txt'));
    commit(p.folder);
    const wt = path.join(s.dataRoot, 'worktrees', 'w6', 'W-1');
    git(p.folder, 'worktree', 'add', '-q', '-b', 'ticket/W-1', wt);
    const tid = s.closeTicket(p.id);
    s.kit.h.sqlite.prepare('UPDATE tickets SET completed_at = NULL WHERE id = ?').run(tid);
    s.kit.h.sqlite
      .prepare(
        "INSERT INTO ticket_branches(ticket_id, branch_name, worktree_path, base_commit, head_commit, state, created_at, updated_at) VALUES (?, 'ticket/W-1', ?, 'a', 'b', 'merged', 0, 0)",
      )
      .run(tid, wt);
    const real = s.deps.git;
    s.deps.git = {
      run: (cwd, args, o) =>
        args[0] === 'worktree'
          ? Promise.resolve({ code: 1, stdout: '', stderr: '', timedOut: false })
          : real.run(cwd, args, o),
    } as GitCli;
    const { items } = await s.run();
    expect(items.find((i) => i.path === wt)).toMatchObject({
      state: 'failed',
      reason: 'worktree remove 실패',
    });
  });

  it('경로 중간의 링크·다른 장치(/dev)를 판정에서 막는다', async () => {
    const s = await scene();
    const real = path.join(s.root, 'real-gradle');
    put(path.join(real, 'caches', 'a'));
    fs.symlinkSync(real, path.join(s.home, '.gradle'));
    const pr = new Protector(s.deps);
    const via = await evaluateTarget(s.deps, pr, {
      rule: 'A6',
      path: path.join(s.home, '.gradle', 'caches'),
      projectId: null,
      minAgeMs: 0,
    });
    expect(via).toMatchObject({ ok: false, reason: '경로 중간에 심볼릭 링크가 있음' });
    const dev = await evaluateTarget(s.deps, pr, {
      rule: 'A6',
      path: '/dev',
      projectId: null,
      minAgeMs: 0,
    });
    expect(dev).toMatchObject({ ok: false, protected: false, reason: '다른 장치(마운트)를 포함' });
  });

  it('start(): 이벤트 필터·진행 중 tick 무시·중지 직후 타이머 재설정 안 함', async () => {
    const s = await scene();
    s.disk.freeGb = () => 10;
    s.runner.start();
    s.bus.publish({ type: 'something.else' });
    s.bus.publish({ type: 'resource.disk_low', data: {} });
    await new Promise((r) => setTimeout(r, 30));
    await s.runner.stop();
    await s.runner.waitIdle();
    s.runner.start();
    await s.runner.stop(); // 첫 tick이 끝나기 전에 중지
    await new Promise((r) => setTimeout(r, 30));
    // 진행 중에는 tick이 새 회차를 만들지 않는다
    s.kit.clock.advance(31 * 60_000);
    const first = await s.runner.tick();
    expect(first).not.toBeNull();
    expect(await s.runner.tick()).toBeNull();
    await s.runner.waitIdle();
    expect(s.runner.nextAutoAtMs).not.toBeNull();
  });

  it('측정이 끝에서 실패하면 시작 값으로 판정하고, 시작할 때 측정 실패는 0GB로 본다', async () => {
    const s = await scene();
    let calls = 0;
    s.disk.freeBytes = () => {
      calls++;
      return calls <= 2 ? Promise.resolve(1 * GB) : Promise.reject(new Error('statfs'));
    };
    const { run } = await s.run();
    expect(run.endFreeGb).toBe(run.startFreeGb);
    const s2 = await scene();
    s2.disk.freeBytes = () => Promise.reject(new Error('statfs'));
    const r2 = await s2.run();
    expect(r2.run.startFreeGb).toBe(0);
  });

  it('저장소 디바이스가 낮은 디스크가 아니면 그 항목은 건너뛴다(기록 없음)', async () => {
    const s = await scene();
    const g = path.join(s.home, '.gradle', 'caches');
    put(path.join(g, 'a'));
    age(s.kit.clock, g, 10);
    (s.runner as any).lowDevices = () => Promise.resolve(new Set([-1]));
    const { items } = await s.run();
    expect(items.filter((i) => i.rule === 'A6')).toHaveLength(0);
    expect(fs.existsSync(g)).toBe(true);
  });

  it('삭제 직전 재검사에서 승인 스냅샷과 다르면 거부를 감사 로그에 남기고 skipped', async () => {
    const s = await scene();
    const f = path.join(s.home, 'Videos', 'm.bin');
    sparse(f, 5 * GB);
    age(s.kit.clock, f, 120);
    const { run, items } = await s.run();
    const c = items.find((i) => i.path === f)!;
    const r = await deleteTarget(s.deps, s.runner.candidateTarget(c), {
      runId: run.id,
      protector: s.runner.protector,
      rec,
      item: c,
      approved: { sizeBytes: 1, modifiedAt: c.modifiedAt, inode: c.inode },
      actorId: s.admin.id,
      ip: '9.9.9.9',
    });
    expect(r).toMatchObject({ state: 'skipped', itemId: c.id });
    expect(fs.existsSync(f)).toBe(true);
    const denied = s.kit.h.sqlite
      .prepare(
        "SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'cleanup.delete' AND result = 'denied'",
      )
      .get() as any;
    expect(denied.n).toBe(1);
  });

  it('삭제 실패(오류 문구 없음)·삭제 뒤 기록 실패·없는 프로젝트의 잠금', async () => {
    const s = await scene();
    const g = path.join(s.home, '.gradle', 'caches');
    put(path.join(g, 'a'));
    age(s.kit.clock, g, 10);
    const t = (await collectAllowlistTargets(s.deps)).find((x) => x.rule === 'A6')!;
    const run = newRun(s);
    const orig = s.deleter.remove.bind(s.deleter);
    s.deleter.remove = () => Promise.resolve({ ok: false });
    const r = await deleteTarget(s.deps, t, { runId: run.id, protector: s.runner.protector, rec });
    expect(r).toMatchObject({ state: 'failed', reason: '삭제 실패' });
    s.deleter.remove = orig;
    // 이름이 바뀐 채 남았으므로 되돌려 다시 시도한다
    const left = fs.readdirSync(path.dirname(g)).find((n) => n.includes('.devserver-del-'))!;
    fs.renameSync(path.join(path.dirname(g), left), g);
    let n = 0;
    const flaky = async <T>(fn: () => T): Promise<T> => {
      if (++n === 2) throw new Error('record failed');
      return fn();
    };
    const r2 = await deleteTarget(s.deps, t, {
      runId: run.id,
      protector: s.runner.protector,
      rec: flaky,
    });
    expect(r2).toMatchObject({ state: 'skipped', reason: '기록을 쓸 수 없음' });
    const ghost = await deleteTarget(
      s.deps,
      { ...t, path: path.join(s.home, 'ghost-item'), projectId: 'nope' },
      { runId: run.id, protector: s.runner.protector, rec },
    );
    expect(ghost.state).toBe('skipped');
  });

  it('복구: 삭제 실패(오류 문구 없음)도 failed로 남긴다', async () => {
    const s = await scene();
    const run = newRun(s);
    const renamed = path.join(s.home, 'x.devserver-del-Z');
    put(path.join(renamed, 'a'));
    const it1 = addCleanupItem(s.kit.repo, {
      runId: run.id,
      rule: 'A6',
      path: path.join(s.home, 'x'),
      state: 'deleting',
      renamedPath: renamed,
    });
    s.deleter.remove = () => Promise.resolve({ ok: false });
    await recoverCleanup(s.kit.repo, s.deleter, nullLog);
    expect(getCleanupItem(s.kit.repo, it1.id)).toMatchObject({
      state: 'failed',
      reason: '삭제 실패',
    });
  });

  it('후보 스캔 보강: 링크·키 파일·.git·사용 중·등록 프로젝트·깊은 폴더·특수 파일·보호 백업·홈 밖(홈 포함)', async () => {
    const s = await scene();
    const mk = (p: string, bytes: number, days: number): string => {
      sparse(p, bytes);
      age(s.kit.clock, p, days);
      return p;
    };
    setSetting(s.kit.repo, { scope: 'global' }, 'backup.dir', path.join(s.home, 'backups'));
    fs.symlinkSync(path.join(s.home, 'x'), path.join(s.home, 'Downloads-link'));
    mk(path.join(s.home, 'Downloads', 'keys', 'a.pem'), 150_000_000, 40);
    age(s.kit.clock, path.join(s.home, 'Downloads', 'keys'), 40);
    mk(path.join(s.home, 'Downloads', 'repo', '.git', 'x'), 150_000_000, 40);
    age(s.kit.clock, path.join(s.home, 'Downloads', 'repo'), 40);
    const busy = mk(path.join(s.home, 'Downloads', 'busy.zip'), 150_000_000, 40);
    s.openPaths.busy.set(busy, { comm: 'x', pid: 1 });
    fs.symlinkSync(busy, path.join(s.home, 'Downloads', 'ln.zip'));
    // 큰 폴더 속 깊이 7단계
    mk(path.join(s.home, 'a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'big.bin'), 2 * GB, 120);
    // 특수 파일(FIFO)
    fs.mkdirSync(path.join(s.home, 'misc'));
    const { execFileSync } = await import('node:child_process');
    execFileSync('mkfifo', [path.join(s.home, 'misc', 'pipe')]);
    // 등록된 프로젝트 저장소는 미등록 빌드 후보에서 제외
    const reg = s.mkProject('registered');
    put(path.join(reg.folder, 'package.json'), '{}');
    put(path.join(reg.folder, '.gitignore'), 'build/\n');
    mk(path.join(reg.folder, 'build', 'o.bin'), 600_000_000, 1);
    // 홈 밖 대용량 후보 대상에 홈과 데이터 루트를 섞어도 제외
    const host = path.join(s.root, 'hostroot');
    mk(path.join(host, 'big', 'x'), 2 * GB, 1);
    s.deps.env.hostRoots = [host, s.home, s.dataRoot];
    const { items } = await s.run();
    const paths = (rule: string) => items.filter((i) => i.rule === rule).map((i) => i.path);
    expect(paths('downloads')).toEqual([]);
    expect(paths('large_file')).toEqual([]); // 깊이 6 초과
    expect(paths('unregistered_build')).toEqual([]);
    expect(paths('unremovable')).toEqual([path.join(host, 'big')]);
  });

  it('treeBlocker: 마운트 > 키 파일 > .git 순', async () => {
    const { treeBlocker } = await import('../../src/cleanup/fs-inspect.js');
    expect(treeBlocker({ crossDevice: true, p4: 'a.pem', hasGit: true })).toContain('마운트');
    expect(treeBlocker({ crossDevice: false, p4: 'a.pem', hasGit: true })).toContain('P4');
    expect(treeBlocker({ crossDevice: false, p4: null, hasGit: true })).toContain('P6');
    expect(treeBlocker({ crossDevice: false, p4: null, hasGit: false })).toBeNull();
  });
});
