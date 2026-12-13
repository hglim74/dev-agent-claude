/* eslint-disable @typescript-eslint/no-explicit-any -- 응답 JSON을 느슨하게 읽는 시험 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { recoverCleanup } from '../../src/cleanup/recovery.js';
import { GB, MS_DAY } from '../../src/cleanup/types.js';
import { CleanupError } from '../../src/cleanup/errors.js';
import {
  addCleanupItem,
  addTrashEntry,
  acquireCleanupLock,
  getCleanupItem,
  isProjectCleanupLocked,
  listCleanupRuns,
  listEventsAfter,
  setSetting,
  startCleanupRun,
  updateCleanupItem,
  updateProjectStatus,
} from '../../src/db/repos/index.js';
import { nullLog } from '../harness/queue-kit.js';

// Step 29: 디스크 정리(20절) — TS-CLN·ST-9. 모든 파일은 시험 루트 아래 임시 폴더에만 둔다(NB-5·6).

import { age, git, put, scene } from '../harness/cleanup-kit.js';

describe('정리 대상 판정과 자동 삭제(20 4절) [FR-CLN-1~4·6~9]', () => {
  it('A6 캐시를 지워 목표(20GB)에 닿으면 A7·A8은 실행하지 않는다', async () => {
    const s = await scene();
    const gradle = path.join(s.home, '.gradle', 'caches');
    put(path.join(gradle, 'a.bin'));
    age(s.kit.clock, gradle, 10);
    const p = s.mkProject('shop');
    const cache = path.join(s.dataRoot, 'cache', 'shop');
    put(path.join(cache, 'c.bin'));
    age(s.kit.clock, cache, 10);
    s.closeTicket(p.id);
    s.disk.freeGb = () => (fs.existsSync(gradle) ? 12 : 24);
    const { run, items } = await s.run();
    expect(fs.existsSync(gradle)).toBe(false);
    expect(fs.existsSync(cache)).toBe(true);
    expect(items.map((i) => [i.rule, i.state])).toContainEqual(['A6', 'deleted']);
    expect(items.some((i) => i.rule === 'A7')).toBe(false);
    expect(run.result).toBe('target_reached');
    expect(run.startFreeGb).toBe(12);
  });

  it('경과가 부족한 A6 캐시는 건너뛰고 사유를 남긴다', async () => {
    const s = await scene();
    const pip = path.join(s.home, '.cache', 'pip');
    put(path.join(pip, 'a.bin'));
    age(s.kit.clock, pip, 3);
    const { items } = await s.run();
    expect(fs.existsSync(pip)).toBe(true);
    const it1 = items.find((i) => i.rule === 'A6')!;
    expect(it1.state).toBe('skipped');
    expect(it1.reason).toBe('경과 3일 < 7일');
  });

  it('다른 프로세스가 열고 있는 캐시는 건너뛴다(P1)', async () => {
    const s = await scene();
    const g = path.join(s.home, '.gradle', 'caches');
    put(path.join(g, 'a.bin'));
    age(s.kit.clock, g, 10);
    s.openPaths.busy.set(path.join(g, 'a.bin'), { comm: 'java', pid: 4123 });
    const { items } = await s.run();
    expect(fs.existsSync(g)).toBe(true);
    expect(items.find((i) => i.rule === 'A6')?.reason).toBe('사용 중(java, PID 4123)');
  });

  it('도구 프로세스가 실행 중이면 A6 캐시를 건너뛴다', async () => {
    const s = await scene();
    const g = path.join(s.home, '.npm', '_cacache');
    put(path.join(g, 'a.bin'));
    age(s.kit.clock, g, 10);
    s.openPaths.comms.add('npm');
    const { items } = await s.run();
    expect(fs.existsSync(g)).toBe(true);
    expect(items.find((i) => i.rule === 'A6')?.state).toBe('skipped');
  });

  it('진행 중 프로젝트(응답 대기 티켓)의 build/·캐시는 삭제 0건, 사유 "진행 중 프로젝트"', async () => {
    const s = await scene();
    const p = s.mkProject('shop');
    put(path.join(p.folder, 'package.json'), '{}');
    put(path.join(p.folder, 'build', 'o.bin'));
    age(s.kit.clock, path.join(p.folder, 'build'), 40);
    const cache = path.join(s.dataRoot, 'cache', 'shop');
    put(path.join(cache, 'c.bin'));
    age(s.kit.clock, cache, 40);
    s.kit.ticket(p.id); // 닫히지 않은 티켓
    const { items } = await s.run();
    expect(fs.existsSync(path.join(p.folder, 'build'))).toBe(true);
    expect(fs.existsSync(cache)).toBe(true);
    const mine = items.filter((i) => i.rule === 'A7' || i.rule === 'A8');
    expect(mine.length).toBeGreaterThan(0);
    for (const i of mine) {
      expect(i.state).toBe('skipped');
      expect(i.reason).toContain('진행 중 프로젝트 shop');
    }
    expect(mine.filter((i) => i.state === 'deleted')).toHaveLength(0);
  });

  it('미push commit이 있는 비진행 저장소는 build/ 포함 삭제 0건(P5)', async () => {
    const s = await scene();
    const p = s.mkProject('app');
    put(path.join(p.folder, 'package.json'), '{}');
    put(path.join(p.folder, '.gitignore'), 'build/\n');
    git(p.folder, 'add', '-A');
    git(p.folder, 'commit', '-q', '-m', 'i');
    put(path.join(p.folder, 'build', 'o.bin'));
    age(s.kit.clock, p.folder, 40);
    const { items } = await s.run();
    expect(fs.existsSync(path.join(p.folder, 'build'))).toBe(true);
    const a8 = items.find((i) => i.rule === 'A8')!;
    expect(a8.state).toBe('skipped');
    expect(a8.reason).toContain('P5');
  });

  it('push된 깨끗한 비진행 프로젝트의 무시된 build/는 A8 조건을 모두 만족하면 삭제된다', async () => {
    const s = await scene();
    const p = s.mkProject('app');
    const bare = path.join(s.root, 'bare.git');
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bare]);
    put(path.join(p.folder, 'package.json'), '{}');
    put(path.join(p.folder, '.gitignore'), 'build/\nnode_modules/\n');
    put(path.join(p.folder, 'src', 'a.ts'));
    git(p.folder, 'add', '-A');
    git(p.folder, 'commit', '-q', '-m', 'i');
    git(p.folder, 'remote', 'add', 'origin', bare);
    git(p.folder, 'push', '-q', 'origin', 'main');
    put(path.join(p.folder, 'build', 'o.bin'));
    put(path.join(p.folder, 'node_modules', 'x', 'i.js')); // 잠금 파일이 추적되지 않으므로 ④ 불충족
    age(s.kit.clock, p.folder, 40);
    const { items } = await s.run();
    expect(fs.existsSync(path.join(p.folder, 'build'))).toBe(false);
    expect(fs.existsSync(path.join(p.folder, 'node_modules'))).toBe(true);
    expect(items.find((i) => i.rule === 'A8' && i.path.endsWith('build'))?.state).toBe('deleted');
    expect(items.find((i) => i.path.endsWith('node_modules'))?.reason).toContain('④');
    expect(fs.existsSync(path.join(p.folder, 'src', 'a.ts'))).toBe(true);
  });

  it('항목 안의 심볼릭 링크는 링크만 지우고 대상은 보존한다', async () => {
    const s = await scene();
    const keep = path.join(s.home, 'keep.txt');
    put(keep, 'important');
    const g = path.join(s.home, '.gradle', 'caches');
    put(path.join(g, 'a.bin'));
    fs.symlinkSync(keep, path.join(g, 'link'));
    age(s.kit.clock, g, 10);
    await s.run();
    expect(fs.existsSync(g)).toBe(false);
    expect(fs.readFileSync(keep, 'utf8')).toBe('important');
  });

  it('항목 경로 자체가 링크이거나 중간에 링크가 있으면 건너뛴다', async () => {
    const s = await scene();
    const real = path.join(s.root, 'elsewhere', 'caches');
    put(path.join(real, 'a.bin'));
    fs.mkdirSync(path.join(s.home, '.gradle'), { recursive: true });
    fs.symlinkSync(real, path.join(s.home, '.gradle', 'caches'));
    const { items } = await s.run();
    expect(fs.existsSync(real)).toBe(true);
    expect(items.find((i) => i.rule === 'A6')?.reason).toBe('항목 경로가 심볼릭 링크');
  });

  it('항목 안에 마운트 지점이 있으면 항목 전체를 건너뛴다', async () => {
    const s = await scene();
    const g = path.join(s.home, '.gradle', 'caches');
    put(path.join(g, 'mnt', 'a.bin'));
    age(s.kit.clock, g, 10);
    fs.writeFileSync(
      s.deps.env.mountinfoPath,
      `1 0 0:1 / / rw - ext4 /dev/x rw\n2 1 0:2 / ${path.join(g, 'mnt')} rw - ext4 /dev/y rw\n`,
    );
    const { items } = await s.run();
    expect(fs.existsSync(g)).toBe(true);
    expect(items.find((i) => i.rule === 'A6')?.reason).toContain('마운트 지점 포함');
  });

  it('P4 키 파일이 든 항목은 통째로 건너뛴다(예: 후보 폴더, A6 패키지 폴더는 예외)', async () => {
    const s = await scene();
    const p = s.mkProject('app');
    put(path.join(p.folder, 'package.json'), '{}');
    put(path.join(p.folder, '.gitignore'), 'build/\n');
    git(p.folder, 'add', '-A');
    git(p.folder, 'commit', '-q', '-m', 'i');
    put(path.join(p.folder, 'build', 'release.keystore'));
    age(s.kit.clock, p.folder, 40);
    const { items } = await s.run();
    expect(fs.existsSync(path.join(p.folder, 'build'))).toBe(true);
    expect(items.find((i) => i.rule === 'A8')?.reason).toContain('P4');
    // A6: 패키지 캐시 안의 인증서 예제 파일은 예외라 지워진다
    const g = path.join(s.home, '.gradle', 'caches');
    put(path.join(g, 'sample.pem'));
    age(s.kit.clock, g, 10);
    const second = await s.run();
    expect(second.items.find((i) => i.rule === 'A6')?.state).toBe('deleted');
  });

  it('보호 경로(P2 실행본, P3 데이터, P4 ~/.ssh, P7, P8)는 판정에서 막힌다', async () => {
    const s = await scene();
    const { Protector } = await import('../../src/cleanup/protect.js');
    const pr = new Protector(s.deps);
    setSetting(s.kit.repo, { scope: 'global' }, 'cleanup.excludePaths', [
      path.join(s.home, 'build-keep'),
    ]);
    fs.mkdirSync(path.join(s.home, 'build-keep'), { recursive: true });
    for (const [p, tag] of [
      [path.join(s.deps.env.releaseDir, 'x'), 'P2'],
      [path.join(s.dataRoot, 'db', 'x'), 'P3'],
      [path.join(s.home, '.ssh', 'id'), 'P4'],
      [path.join(s.home, 'dev_tools', 'x'), 'P7'],
      [path.join(s.home, 'build-keep', 'x'), 'P8'],
      [path.join(s.home, 'proj', '.git', 'HEAD'), 'P6'],
      [path.join(s.home, 'a', '.env.local'), 'P4'],
    ] as const) {
      expect(await pr.check(p), p).toContain(tag);
    }
  });

  it('A2는 보관 30일이 지난 휴지통만 지운다(30일 미만은 디스크가 부족해도 유지)', async () => {
    const s = await scene();
    const p = s.mkProject('gone', false);
    updateProjectStatus(s.kit.repo, p.id, 'archived');
    const old = path.join(s.dataRoot, 'trash', 'old-1');
    const fresh = path.join(s.dataRoot, 'trash', 'new-1');
    put(path.join(old, 'a'));
    put(path.join(fresh, 'a'));
    const e1 = addTrashEntry(s.kit.repo, {
      projectId: p.id,
      kind: 'project_folder',
      originalPath: '/x',
      trashPath: old,
    });
    addTrashEntry(s.kit.repo, {
      projectId: p.id,
      kind: 'project_folder',
      originalPath: '/y',
      trashPath: fresh,
    });
    s.kit.clock.advance(31 * MS_DAY);
    age(s.kit.clock, old, 40);
    s.kit.h.sqlite
      .prepare('UPDATE trash_entries SET expires_at = ? WHERE id = ?')
      .run(s.kit.clock.now() - 1, e1.id);
    s.kit.h.sqlite
      .prepare('UPDATE trash_entries SET expires_at = ? WHERE id <> ?')
      .run(s.kit.clock.now() + 5 * MS_DAY, e1.id);
    await s.run();
    expect(fs.existsSync(old)).toBe(false);
    expect(fs.existsSync(fresh)).toBe(true);
    const row = s.kit.h.sqlite
      .prepare('SELECT purged_at FROM trash_entries WHERE id = ?')
      .get(e1.id) as any;
    expect(row.purged_at).not.toBeNull();
  });

  it('A5는 종료된 티켓의 깨끗한 worktree만 지운다(진행 중 프로젝트는 건너뜀)', async () => {
    const s = await scene();
    const p = s.mkProject('wt');
    put(path.join(p.folder, 'a.txt'));
    git(p.folder, 'add', '-A');
    git(p.folder, 'commit', '-q', '-m', 'i');
    const wt = path.join(s.dataRoot, 'worktrees', 'wt', 'WT-1');
    git(p.folder, 'worktree', 'add', '-q', '-b', 'ticket/WT-1', wt);
    const tid = s.closeTicket(p.id);
    s.kit.h.sqlite
      .prepare(
        "INSERT INTO ticket_branches(ticket_id, branch_name, worktree_path, base_commit, head_commit, state, created_at, updated_at) VALUES (?, 'ticket/WT-1', ?, 'a', 'b', 'merged', 0, 0)",
      )
      .run(tid, wt);
    const { items } = await s.run();
    expect(fs.existsSync(wt)).toBe(false);
    expect(items.find((i) => i.rule === 'A5')?.state).toBe('deleted');
    expect(git(p.folder, 'branch', '--list', 'ticket/WT-1')).toContain('ticket/WT-1');
  });

  it('권한 도우미가 없으면 도우미 항목만 건너뛰고 회차는 성공한다(ERR-CLN-5)', async () => {
    const s = await scene();
    s.rootd.available = false;
    const { run, items } = await s.run();
    expect(run.result).not.toBeNull();
    expect(run.result).not.toBe('interrupted');
    const a3 = items.find((i) => i.rule === 'A3');
    expect(a3?.state).toBe('skipped');
    expect(a3?.reason).toBe('건너뜀(권한 도우미 없음)');
    expect(items.filter((i) => i.rule === 'A4').every((i) => i.state === 'skipped')).toBe(true);
  });

  it('도우미가 있으면 A3·A4를 고정 명령으로 실행한다', async () => {
    const s = await scene();
    s.rootd.responses.set('apt-clean', { ok: true, freedBytes: 123 });
    await s.run();
    expect(s.rootd.calls.map((c) => c.cmd)).toEqual(
      expect.arrayContaining(['tmp-clean', 'apt-clean', 'journal-vacuum']),
    );
  });

  it('삭제 실패는 failed로 남기고 다음 항목을 계속한다(ERR-CLN-3)', async () => {
    const s = await scene();
    const a = path.join(s.home, '.cache', 'pip');
    const b = path.join(s.home, '.cache', 'uv');
    put(path.join(a, 'x'));
    put(path.join(b, 'x'));
    age(s.kit.clock, a, 10);
    age(s.kit.clock, b, 10);
    s.deleter.failFor.add(`${a}.devserver-del-`); // 접두어 일치 아님: 아래에서 실제 경로로 실패 주입
    const orig = s.deleter.remove.bind(s.deleter);
    s.deleter.remove = (p: string) =>
      p.startsWith(a) ? Promise.resolve({ ok: false, error: 'Permission denied' }) : orig(p);
    const { items } = await s.run();
    expect(items.find((i) => i.path === a)?.state).toBe('failed');
    expect(items.find((i) => i.path === b)?.state).toBe('deleted');
    expect(fs.existsSync(b)).toBe(false);
  });

  it('autoDelete=false면 아무것도 지우지 않고 후보만 보고한다', async () => {
    const s = await scene();
    setSetting(s.kit.repo, { scope: 'global' }, 'cleanup.autoDelete', false);
    const g = path.join(s.home, '.gradle', 'caches');
    put(path.join(g, 'a.bin'));
    age(s.kit.clock, g, 10);
    const { items } = await s.run();
    expect(fs.existsSync(g)).toBe(true);
    expect(items.filter((i) => i.state === 'deleted')).toHaveLength(0);
  });
});

describe('후보 수집·승인(20 5절, ST-9) [FR-CLN-1~4·6~9]', () => {
  const bigFile = (s: Awaited<ReturnType<typeof scene>>, name = 'movie.bin'): string => {
    const f = path.join(s.home, 'Videos', name);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, '');
    fs.truncateSync(f, 5 * GB); // 희소 파일: 실제 디스크는 쓰지 않는다
    age(s.kit.clock, f, 120);
    return f;
  };

  it('허용 목록 밖의 5GB 파일은 D=1GB여도 남고 후보에만 나타난다', async () => {
    const s = await scene();
    const f = bigFile(s);
    const { run, items } = await s.run();
    expect(fs.existsSync(f)).toBe(true);
    expect(s.deleter.removed).toHaveLength(0);
    const c = items.find((i) => i.path === f)!;
    expect(c.state).toBe('candidate');
    expect(c.rule).toBe('large_file');
    expect(c.sizeBytes).toBe(5 * GB);
    expect(run.scannedAt).not.toBeNull();
    expect(run.result).toBe('blocked');
  });

  it('승인 전에 파일을 수정하면 409 stale_target이고 삭제하지 않는다', async () => {
    const s = await scene();
    const f = bigFile(s);
    const { run, items } = await s.run();
    const c = items.find((i) => i.path === f)!;
    fs.appendFileSync(f, 'more');
    const err = await s.runner
      .approve(
        {
          runId: run.id,
          items: [{ id: c.id, sizeBytes: c.sizeBytes, modifiedAt: c.modifiedAt, inode: c.inode }],
        },
        { userId: s.admin.id, ip: null },
      )
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CleanupError);
    expect((err as CleanupError).code).toBe('stale_target');
    expect(fs.existsSync(f)).toBe(true);
    expect(getCleanupItem(s.kit.repo, c.id)?.state).toBe('candidate');
  });

  it('요청 값이 스캔 시점과 다르면 409 stale_target, 하나라도 실패하면 전체 거부', async () => {
    const s = await scene();
    const f1 = bigFile(s, 'a.bin');
    const f2 = bigFile(s, 'b.bin');
    const { run, items } = await s.run();
    const [c1, c2] = [f1, f2].map((f) => items.find((i) => i.path === f)!);
    const err = await s.runner
      .approve(
        {
          runId: run.id,
          items: [
            { id: c1!.id, sizeBytes: c1!.sizeBytes, modifiedAt: c1!.modifiedAt, inode: c1!.inode },
            { id: c2!.id, sizeBytes: 1, modifiedAt: c2!.modifiedAt, inode: c2!.inode },
          ],
        },
        { userId: s.admin.id, ip: null },
      )
      .catch((e: unknown) => e);
    expect((err as CleanupError).code).toBe('stale_target');
    expect((err as CleanupError).details.map((d) => d.path)).toEqual([f2]);
    expect(fs.existsSync(f1)).toBe(true);
    expect(fs.existsSync(f2)).toBe(true);
  });

  it('승인한 후보는 삭제되고 감사 로그와 승인자가 남는다(1회만 유효)', async () => {
    const s = await scene();
    const f = bigFile(s);
    const { run, items } = await s.run();
    const c = items.find((i) => i.path === f)!;
    const res = await s.runner.approve(
      {
        runId: run.id,
        items: [{ id: c.id, sizeBytes: c.sizeBytes, modifiedAt: c.modifiedAt, inode: c.inode }],
      },
      { userId: s.admin.id, ip: '1.2.3.4' },
    );
    await s.runner.waitIdle();
    expect(res.itemIds).toEqual([c.id]);
    expect(fs.existsSync(f)).toBe(false);
    const row = getCleanupItem(s.kit.repo, c.id)!;
    expect(row.state).toBe('deleted');
    expect(row.approvedBy).toBe(s.admin.id);
    const audits = s.kit.h.sqlite
      .prepare("SELECT action, result FROM audit_logs WHERE action LIKE 'cleanup.%' ORDER BY rowid")
      .all() as { action: string; result: string }[];
    expect(audits.map((a) => a.action)).toEqual(
      expect.arrayContaining(['cleanup.run', 'cleanup.approve', 'cleanup.delete']),
    );
    // 같은 항목을 다시 승인하면 already_decided
    const again = await s.runner
      .approve(
        {
          runId: run.id,
          items: [{ id: c.id, sizeBytes: c.sizeBytes, modifiedAt: c.modifiedAt, inode: c.inode }],
        },
        { userId: s.admin.id, ip: null },
      )
      .catch((e: unknown) => e);
    expect((again as CleanupError).code).toBe('already_decided');
  });

  it('스캔 후 24시간이 지나면 candidate_expired, 서버가 지울 수 없는 항목은 not_removable', async () => {
    const s = await scene();
    const f = bigFile(s);
    const { run, items } = await s.run();
    const c = items.find((i) => i.path === f)!;
    s.kit.h.sqlite.prepare("UPDATE cleanup_items SET rule = 'unremovable' WHERE id = ?").run(c.id);
    const body = {
      runId: run.id,
      items: [{ id: c.id, sizeBytes: c.sizeBytes, modifiedAt: c.modifiedAt, inode: c.inode }],
    };
    const nr = await s.runner
      .approve(body, { userId: s.admin.id, ip: null })
      .catch((e: unknown) => e);
    expect((nr as CleanupError).code).toBe('not_removable');
    s.kit.clock.advance(25 * 3_600_000);
    const ex = await s.runner
      .approve(body, { userId: s.admin.id, ip: null })
      .catch((e: unknown) => e);
    expect((ex as CleanupError).code).toBe('candidate_expired');
    expect(fs.existsSync(f)).toBe(true);
  });

  it('스캔 뒤 보호 대상(진행 중 프로젝트)이 되면 409 protected_target', async () => {
    const s = await scene();
    const p = s.mkProject('late', false);
    const f = path.join(p.folder, 'big.bin');
    fs.writeFileSync(f, '');
    fs.truncateSync(f, 5 * GB);
    age(s.kit.clock, f, 120);
    updateProjectStatus(s.kit.repo, p.id, 'archived');
    const { run, items } = await s.run();
    const c = items.find((i) => i.path === f)!;
    expect(c.state).toBe('candidate');
    s.kit.ticket(p.id);
    const err = await s.runner
      .approve(
        {
          runId: run.id,
          items: [{ id: c.id, sizeBytes: c.sizeBytes, modifiedAt: c.modifiedAt, inode: c.inode }],
        },
        { userId: s.admin.id, ip: null },
      )
      .catch((e: unknown) => e);
    expect((err as CleanupError).code).toBe('protected_target');
  });

  it('Docker·snap·다운로드 후보와 홈 밖 대용량(삭제 불가)을 분류한다', async () => {
    const s = await scene();
    s.rootd.responses.set('docker-list', {
      ok: true,
      data: {
        images: [
          { id: `sha256:${'a'.repeat(64)}`, sizeBytes: 3 * GB, inUse: false },
          { id: `sha256:${'b'.repeat(64)}`, inUse: true },
        ],
        volumes: [{ name: 'vol1', sizeBytes: 2 * GB, inUse: false }],
      },
    });
    // FakeRootdClient의 응답은 data를 포함해 반환된다
    s.deps.env.listDisabledSnaps = () =>
      Promise.resolve([{ name: 'core20', revision: '1', sizeBytes: GB }]);
    const dl = path.join(s.home, 'Downloads', 'big.iso');
    fs.mkdirSync(path.dirname(dl), { recursive: true });
    fs.writeFileSync(dl, '');
    fs.truncateSync(dl, 200 * 1_000_000);
    age(s.kit.clock, dl, 60);
    const host = path.join(s.root, 'host', 'varlib');
    fs.mkdirSync(host, { recursive: true });
    fs.writeFileSync(path.join(host, 'x'), '');
    fs.truncateSync(path.join(host, 'x'), 2 * GB);
    s.deps.env.hostRoots = [path.join(s.root, 'host')];
    const { items } = await s.run();
    const by = (rule: string) => items.filter((i) => i.rule === rule);
    expect(by('docker_image')).toHaveLength(1);
    expect(by('docker_volume')).toHaveLength(1);
    expect(by('snap_revision')).toHaveLength(1);
    expect(by('downloads')[0]?.path).toBe(dl);
    expect(by('unremovable')[0]?.path).toBe(host);
  });
});

describe('안전 삭제·경합·복구(20 7절) [FR-CLN-1~4·6~9]', () => {
  it('삭제 중에는 프로젝트 잠금이 걸려 있고(배정 보류) 끝나면 풀린다', async () => {
    const s = await scene();
    const p = s.mkProject('lk', false);
    updateProjectStatus(s.kit.repo, p.id, 'archived');
    const cache = path.join(s.dataRoot, 'cache', 'lk');
    put(path.join(cache, 'c.bin'));
    age(s.kit.clock, cache, 10);
    let lockedDuring = false;
    s.openPaths.onCheck = (abs) => {
      if (abs.startsWith(cache)) lockedDuring ||= isProjectCleanupLocked(s.kit.repo, p.id);
    };
    const { items } = await s.run();
    expect(lockedDuring).toBe(true);
    expect(items.find((i) => i.rule === 'A7')?.state).toBe('deleted');
    expect(isProjectCleanupLocked(s.kit.repo, p.id)).toBe(false);
    const left = s.kit.h.sqlite.prepare('SELECT COUNT(*) AS c FROM cleanup_locks').get() as any;
    expect(left.c).toBe(0);
  });

  it('삭제 직전(잠금 전)에 작업이 배정되면 진행 중 프로젝트가 되어 건너뛴다', async () => {
    const s = await scene();
    const p = s.mkProject('race', false);
    updateProjectStatus(s.kit.repo, p.id, 'archived');
    const cache = path.join(s.dataRoot, 'cache', 'race');
    put(path.join(cache, 'c.bin'));
    age(s.kit.clock, cache, 10);
    // 대상 수집 뒤 첫 사용 여부 확인 때 작업이 배정되는 상황을 주입한다.
    const t = s.kit.ticket(p.id);
    s.openPaths.onCheck = () => undefined;
    const target = (await import('../../src/cleanup/allowlist.js')).collectAllowlistTargets;
    const targets = await target(s.deps);
    const a7 = targets.find((x) => x.rule === 'A7')!;
    s.kit.job(t); // 잠금 전에 queued 작업이 생김
    const { deleteTarget } = await import('../../src/cleanup/safe-delete.js');
    const run = startCleanupRun(s.kit.repo, {
      triggerKind: 'manual',
      autoDelete: true,
      startFreeGb: 1,
      targetGb: 20,
    });
    const r = await deleteTarget(s.deps, a7, {
      runId: run.id,
      protector: s.runner.protector,
      rec: async (fn) => fn(),
    });
    expect(r.state).toBe('skipped');
    expect(r.reason).toContain('진행 중 프로젝트 race');
    expect(fs.existsSync(cache)).toBe(true);
  });

  it('이름을 바꾼 뒤 사용 중이 발견되면 원래 이름으로 되돌린다', async () => {
    const s = await scene();
    const g = path.join(s.home, '.gradle', 'caches');
    put(path.join(g, 'a.bin'));
    age(s.kit.clock, g, 10);
    let calls = 0;
    s.openPaths.inUse = (abs: string) => {
      calls++;
      // 첫 판정은 통과, 이름을 바꾼 뒤의 확인에서 사용 중
      return Promise.resolve(abs.includes('.devserver-del-') ? { comm: 'java', pid: 7 } : null);
    };
    const { items } = await s.run();
    expect(calls).toBeGreaterThan(1);
    expect(fs.existsSync(g)).toBe(true);
    expect(items.find((i) => i.rule === 'A6')?.state).toBe('skipped');
    expect(items.find((i) => i.rule === 'A6')?.reason).toContain('사용 중(java, PID 7)');
  });

  it('되돌릴 이름이 이미 새로 생겼으면 이름 바꾼 쪽을 남긴다', async () => {
    const s = await scene();
    const g = path.join(s.home, '.gradle', 'caches');
    put(path.join(g, 'a.bin'));
    age(s.kit.clock, g, 10);
    s.openPaths.inUse = (abs: string) => {
      if (abs.includes('.devserver-del-')) {
        put(path.join(g, 'new.bin')); // 새 프로세스가 같은 이름을 다시 만듦
        return Promise.resolve({ comm: 'java', pid: 7 });
      }
      return Promise.resolve(null);
    };
    const { items } = await s.run();
    const it1 = items.find((i) => i.rule === 'A6')!;
    expect(it1.state).toBe('skipped');
    expect(it1.reason).toContain('.devserver-del-');
    expect(fs.existsSync(path.join(g, 'new.bin'))).toBe(true);
  });

  it('기록을 쓸 수 없으면 삭제하지 않는다(NFR-5)', async () => {
    const s = await scene();
    const g = path.join(s.home, '.gradle', 'caches');
    put(path.join(g, 'a.bin'));
    age(s.kit.clock, g, 10);
    const { deleteTarget } = await import('../../src/cleanup/safe-delete.js');
    const { collectAllowlistTargets } = await import('../../src/cleanup/allowlist.js');
    const t = (await collectAllowlistTargets(s.deps)).find((x) => x.rule === 'A6')!;
    const run = startCleanupRun(s.kit.repo, {
      triggerKind: 'manual',
      autoDelete: true,
      startFreeGb: 1,
      targetGb: 20,
    });
    const r = await deleteTarget(s.deps, t, {
      runId: run.id,
      protector: s.runner.protector,
      rec: () => Promise.reject(new Error('SQLITE_FULL')),
    });
    expect(r.state).toBe('skipped');
    expect(fs.existsSync(g)).toBe(true);
    expect(s.deleter.removed).toHaveLength(0);
  });

  it('ENOSPC면 예약 파일을 지워 기록 공간을 만들고, 목표 달성 시 다시 만든다(ERR-CLN-8)', async () => {
    const s = await scene();
    expect(await s.runner.reserve.ensure()).toBe(true);
    expect(fs.existsSync(s.runner.reserve.file)).toBe(true);
    let first = true;
    const rec = (s.runner as any).rec as <T>(fn: () => T) => Promise<T>;
    const out = await rec(() => {
      if (first) {
        first = false;
        throw Object.assign(new Error('full'), { code: 'SQLITE_FULL' });
      }
      return 'ok';
    });
    expect(out).toBe('ok');
    expect(fs.existsSync(s.runner.reserve.file)).toBe(false);
    s.disk.freeGb = () => 30;
    await s.run();
    expect(fs.existsSync(s.runner.reserve.file)).toBe(true);
    // 그 밖의 오류는 그대로 던진다
    await expect(
      rec(() => {
        throw new Error('x');
      }),
    ).rejects.toThrow('x');
    await s.runner.reserve.release();
    await expect(
      rec(() => {
        throw Object.assign(new Error('full'), { code: 'ENOSPC' });
      }),
    ).rejects.toThrow('full');
  });

  it('삭제 도중 서버가 종료된 뒤 재기동하면 .devserver-del-*를 마저 지우고 잠금·회차를 정리한다', async () => {
    const s = await scene();
    const p = s.mkProject('crash', false);
    updateProjectStatus(s.kit.repo, p.id, 'archived');
    const run = startCleanupRun(s.kit.repo, {
      triggerKind: 'auto',
      autoDelete: true,
      startFreeGb: 1,
      targetGb: 20,
    });
    const orig = path.join(s.home, '.gradle', 'caches');
    const renamed = `${orig}.devserver-del-X1`;
    put(path.join(renamed, 'a.bin'));
    const i1 = addCleanupItem(s.kit.repo, {
      runId: run.id,
      rule: 'A6',
      path: orig,
      state: 'deleting',
      renamedPath: renamed,
    });
    const i2 = addCleanupItem(s.kit.repo, {
      runId: run.id,
      rule: 'A6',
      path: path.join(s.home, 'x'),
      state: 'deleting',
      renamedPath: `${path.join(s.home, 'x')}.devserver-del-X2`,
    });
    acquireCleanupLock(s.kit.repo, { path: orig, projectId: p.id, runId: run.id });
    const res = await recoverCleanup(s.kit.repo, s.deleter, nullLog);
    expect(res).toMatchObject({
      resumedDeletes: 1,
      skipped: 1,
      locksCleared: 1,
      interruptedRun: true,
    });
    expect(fs.existsSync(renamed)).toBe(false);
    expect(getCleanupItem(s.kit.repo, i1.id)?.state).toBe('deleted');
    expect(getCleanupItem(s.kit.repo, i2.id)?.state).toBe('skipped');
    expect(listCleanupRuns(s.kit.repo, 1)[0]?.result).toBe('interrupted');
    const none = await recoverCleanup(s.kit.repo, s.deleter, nullLog);
    expect(none).toMatchObject({
      resumedDeletes: 0,
      skipped: 0,
      locksCleared: 0,
      interruptedRun: false,
    });
    updateCleanupItem(s.kit.repo, i1.id, { state: 'deleting', renamedPath: renamed });
    put(path.join(renamed, 'b'));
    s.deleter.failFor.add(renamed);
    await recoverCleanup(s.kit.repo, s.deleter, nullLog);
    expect(getCleanupItem(s.kit.repo, i1.id)?.state).toBe('failed');
  });
});

describe('회차 시작·종료·알림(20 2·8절) [FR-CLN-1~4·6~9]', () => {
  it('D가 startGb 이상이면 자동 회차를 시작하지 않고, 미만이면 시작한다(회차는 동시에 1개)', async () => {
    const s = await scene();
    s.disk.freeGb = () => 16;
    expect(await s.runner.tick()).toBeNull();
    s.disk.freeGb = () => 14;
    const r = await s.runner.tick();
    expect(r?.triggerKind).toBe('auto');
    const dup = await s.runner.startRun('manual').catch((e: unknown) => e);
    expect((dup as CleanupError).code).toBe('cleanup_running');
    await s.runner.waitIdle();
  });

  it('목표를 못 채운 회차 뒤 다음 자동 회차는 30분(D<5GB면 10분) 후다', async () => {
    const s = await scene();
    s.disk.freeGb = () => 12;
    await s.runner.tick();
    await s.runner.waitIdle();
    expect(await s.runner.tick()).toBeNull();
    s.kit.clock.advance(29 * 60_000);
    expect(await s.runner.tick()).toBeNull();
    s.kit.clock.advance(2 * 60_000);
    expect(await s.runner.tick()).not.toBeNull();
    await s.runner.waitIdle();
    s.disk.freeGb = () => 3;
    s.kit.clock.advance(31 * 60_000);
    await s.runner.tick();
    await s.runner.waitIdle();
    s.kit.clock.advance(9 * 60_000);
    expect(await s.runner.tick()).toBeNull();
    s.kit.clock.advance(2 * 60_000);
    expect(await s.runner.tick()).not.toBeNull();
    await s.runner.waitIdle();
  });

  it('회차 결과별 알림: 5~15GB는 action_required 1건, 5GB 미만은 배정 중단 알림도 하루 1회', async () => {
    const s = await scene();
    s.disk.freeGb = () => 11;
    await s.run();
    const rows = () =>
      s.kit.h.sqlite
        .prepare('SELECT event, title, dedupe_key FROM notifications ORDER BY rowid')
        .all() as any[];
    expect(rows().map((r) => r.event)).toEqual(['action_required']);
    expect(rows()[0].title).toMatch(
      /^디스크 여유 11GB\. 0GB를 정리했고 승인할 후보 0건\(0GB\)이 있습니다\.$/,
    );
    s.disk.freeGb = () => 3;
    await s.run();
    await s.run();
    const keys = rows().map((r) => r.dedupe_key as string);
    expect(keys.filter((k) => k.startsWith('system:disk:'))).toHaveLength(1);
    expect(keys.filter((k) => k.startsWith('system:disk_blocked:'))).toHaveLength(1);
    s.disk.freeGb = () => 25;
    const ok = await s.run();
    expect(ok.run.result).toBe('target_reached');
    expect(rows().some((r) => r.event === 'cleanup_done')).toBe(true);
  });

  it('startGb ≤ D < targetGb로 끝나면 below_target, 이벤트 cleanup.updated를 낸다', async () => {
    const s = await scene();
    s.disk.freeGb = () => 17;
    const { run } = await s.run();
    expect(run.result).toBe('below_target');
    const ev = listEventsAfter(s.kit.repo, 0);
    void ev;
    const seen: string[] = [];
    s.bus.subscribe((e) => seen.push(e.type));
    await s.run();
    expect(seen).toContain('cleanup.updated');
  });

  it('미리보기는 삭제·잠금 없이 대상·용량·건너뜀 사유를 보여 준다(FR-CLN-7)', async () => {
    const s = await scene();
    const a = path.join(s.home, '.cache', 'uv');
    const b = path.join(s.home, '.cache', 'yarn');
    put(path.join(a, 'x'), '12345');
    put(path.join(b, 'x'));
    age(s.kit.clock, a, 10);
    age(s.kit.clock, b, 1);
    const pv = await s.runner.preview();
    expect(fs.existsSync(a) && fs.existsSync(b)).toBe(true);
    expect(s.deleter.removed).toHaveLength(0);
    const ia = pv.items.find((i) => i.path === a)!;
    expect(ia).toMatchObject({ willDelete: true, sizeBytes: 5, skipReason: null });
    expect(pv.items.find((i) => i.path === b)?.skipReason).toBe('경과 1일 < 7일');
    expect(pv.estimatedBytes).toBeGreaterThanOrEqual(5);
    expect(listCleanupRuns(s.kit.repo, 5)).toHaveLength(0);
  });

  it('start()/stop(): 주기 확인과 resource.disk_low 이벤트로 자동 회차를 시작한다', async () => {
    const s = await scene();
    s.disk.freeGb = () => 10;
    s.runner.start();
    await new Promise((r) => setTimeout(r, 50));
    await s.runner.waitIdle();
    expect(listCleanupRuns(s.kit.repo, 5).length).toBe(1);
    await s.runner.stop();
  });
});
