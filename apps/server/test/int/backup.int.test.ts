import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { FakeClock } from '../../src/adapters/host/clock.js';
import { UlidGen } from '../../src/adapters/host/id-gen.js';
import type { GitBundler } from '../../src/adapters/process/git-bundle.js';
import { BackupService } from '../../src/backup/service.js';
import { restoreCheck, restoreDb, verifyDbBackup, RestoreError } from '../../src/backup/restore.js';
import { listSnapshots } from '../../src/backup/snapshot.js';
import { openDb } from '../../src/db/client.js';
import { runMigrations } from '../../src/db/migrate.js';
import { setServerState } from '../../src/db/repos/server-state.js';
import type { AdminIo } from '../../src/cli/admin.js';
import { runCheck } from '../../src/cli/check.js';
import { runInit } from '../../src/cli/init.js';
import { runOpsCommand } from '../../src/cli/ops.js';
import { loadServerEnv } from '../../src/config/server-env.js';
import { getTestRoot } from '../harness/test-root.js';

// Step 38: 백업→복원→대조(RT-5 자동화분), devserver init·check·admin 시험. 모든 파일은 시험 루트 아래.

function io(): AdminIo & { lines: string[]; errs: string[] } {
  const lines: string[] = [];
  const errs: string[] = [];
  return {
    lines,
    errs,
    out: (l) => lines.push(l),
    err: (l) => errs.push(l),
    prompt: () => Promise.resolve(''),
    promptSecret: () => Promise.resolve(''),
  };
}

async function scene(external = false) {
  const root = fs.mkdtempSync(path.join(getTestRoot().root, 'bk-'));
  const dataRoot = path.join(root, 'data');
  fs.mkdirSync(path.join(dataRoot, 'attachments'), { recursive: true });
  fs.writeFileSync(path.join(dataRoot, 'attachments', 'a.txt'), 'attach');
  fs.mkdirSync(path.join(dataRoot, 'artifacts'), { recursive: true });
  fs.writeFileSync(path.join(dataRoot, 'artifacts', 'app.aab'), 'bin');
  // 백업에 들어가면 안 되는 것
  fs.writeFileSync(path.join(dataRoot, 'attachments', 'master.key'), 'secret');
  const db = openDb({ file: path.join(dataRoot, 'db', 'devserver.sqlite') });
  await runMigrations(db);
  const clock = new FakeClock(Date.UTC(2026, 5, 1, 18, 0, 0));
  const repo = { db: db.db, clock, ids: new UlidGen(clock) };
  setServerState(repo, 'marker', { v: 1 });
  const bundled: string[] = [];
  const bundler: GitBundler = {
    create: (repoPath, out) => {
      bundled.push(repoPath);
      fs.writeFileSync(out, 'bundle');
      return Promise.resolve();
    },
  };
  const proj = path.join(root, 'proj');
  fs.mkdirSync(path.join(proj, '.git'), { recursive: true });
  const externalDir = external ? path.join(root, 'ext') : null;
  const svc = new BackupService({
    repo,
    sqlite: db.sqlite,
    clock,
    dataRoot,
    backupDir: () => path.join(dataRoot, 'backups'),
    externalDir: () => externalDir,
    serverVersion: 't',
    migrationCount: () => 2,
    projects: () => [{ slug: 'shop', path: proj }],
    bundler,
  });
  return {
    root,
    dataRoot,
    db,
    repo,
    clock,
    svc,
    bundled,
    externalDir,
    backupDir: path.join(dataRoot, 'backups'),
  };
}

describe('백업·복원·대조', () => {
  it('백업 → 손상 → 복원 → 대조: 데이터가 돌아오고 배정은 멈추며 이전 db/는 보존된다', async () => {
    const s = await scene(true);
    const r = await s.svc.runNow();
    expect(r.ok).toBe(true);
    expect(r.externalOk).toBe(true);
    const [dbSnap] = listSnapshots(s.backupDir, 'db');
    expect(dbSnap).toBeDefined();
    expect(fs.statSync(path.join(dbSnap!.dir, 'devserver.sqlite')).mode & 0o777).toBe(0o600);
    // 외부 위치에 같은 파일과 manifest
    const ext = listSnapshots(s.externalDir!, 'db');
    expect(ext).toHaveLength(1);
    expect(fs.existsSync(path.join(ext[0]!.dir, 'manifest.json'))).toBe(true);
    // 첨부는 들어가고 master.key는 빠진다. git bundle은 만들어진다.
    const att = listSnapshots(s.backupDir, 'attachments')[0]!;
    expect(fs.existsSync(path.join(att.dir, 'a.txt'))).toBe(true);
    expect(fs.existsSync(path.join(att.dir, 'master.key'))).toBe(false);
    expect(s.bundled).toHaveLength(1);
    expect(fs.readdirSync(path.join(s.backupDir, 'bundles', 'shop'))).toHaveLength(1);

    // restore-check
    const chk = restoreCheck(dbSnap!.dir, s.root);
    expect(chk.integrity).toBe('ok');
    expect(chk.rowCounts['server_state']).toBeGreaterThan(0);

    // 백업 뒤 데이터 변경 → 복원하면 백업 시점으로 돌아간다
    setServerState(s.repo, 'marker', { v: 2 });
    s.db.close();
    s.clock.advance(1000);
    const res = restoreDb(s.dataRoot, dbSnap!.dir, s.clock.now());
    expect(res.brokenDir).not.toBeNull();
    expect(fs.existsSync(res.brokenDir!)).toBe(true);
    const out = io();
    expect(
      await runOpsCommand(['dispatch', 'status'], out, { dataRoot: s.dataRoot, clock: s.clock }),
    ).toBe(0);
    // markRestored는 CLI restore가 호출한다 — CLI 경로로 한 번 더
    const out2 = io();
    const code = await runOpsCommand(['restore', dbSnap!.dir], out2, {
      dataRoot: s.dataRoot,
      clock: s.clock,
    });
    expect(code).toBe(0);
    const st = io();
    await runOpsCommand(['dispatch', 'status'], st, { dataRoot: s.dataRoot, clock: s.clock });
    expect(st.lines.join('\n')).toContain('일시정지');
    const db2 = openDb({ file: path.join(s.dataRoot, 'db', 'devserver.sqlite') });
    const v = db2.sqlite
      .prepare("SELECT value_json FROM server_state WHERE key='marker'")
      .get() as {
      value_json: string;
    };
    expect(JSON.parse(v.value_json)).toEqual({ v: 1 });
    expect(
      db2.sqlite.prepare("SELECT 1 FROM server_state WHERE key='restore_notice'").get(),
    ).toBeTruthy();
    db2.close();
  });

  it('manifest와 SHA-256이 다르면 복원을 거부한다', async () => {
    const s = await scene();
    await s.svc.runNow();
    const snap = listSnapshots(s.backupDir, 'db')[0]!;
    fs.appendFileSync(path.join(snap.dir, 'devserver.sqlite'), 'x');
    expect(() => verifyDbBackup(snap.dir)).toThrow(RestoreError);
    s.db.close();
    const out = io();
    expect(
      await runOpsCommand(['restore', snap.dir], out, { dataRoot: s.dataRoot, clock: s.clock }),
    ).toBe(1);
    // 거부했으므로 현재 db/는 그대로
    expect(fs.existsSync(path.join(s.dataRoot, 'db', 'devserver.sqlite'))).toBe(true);
  });

  it('첨부는 직전 스냅샷과 같은 파일을 하드링크한다', async () => {
    const s = await scene();
    await s.svc.runNow();
    s.clock.advance(6 * 3_600_000);
    await s.svc.runNow();
    const [a, b] = listSnapshots(s.backupDir, 'attachments');
    expect(fs.statSync(path.join(a!.dir, 'a.txt')).ino).toBe(
      fs.statSync(path.join(b!.dir, 'a.txt')).ino,
    );
    s.db.close();
  });

  it('외부 위치가 없으면 externalConfigured=false, 슬롯 타이머가 DB를 백업한다', async () => {
    const s = await scene();
    expect(s.svc.externalConfigured()).toBe(false);
    s.svc.start();
    s.clock.advance(6 * 3_600_000);
    await s.svc.stop();
    expect(listSnapshots(s.backupDir, 'db').length).toBeGreaterThanOrEqual(1);
    s.db.close();
  });
});

describe('devserver init·check', () => {
  it('init은 폴더 700·파일 600을 만들고 다시 실행해도 덮어쓰지 않으며 server.env가 로드된다', () => {
    const home = fs.mkdtempSync(path.join(getTestRoot().root, 'home-'));
    const o = io();
    runInit(o, {
      homeDir: home,
      dataRoot: path.join(home, 'data'),
      systemRepoPath: path.join(home, 'repo'),
    });
    const cfg = path.join(home, '.config', 'devserver');
    expect(fs.statSync(cfg).mode & 0o777).toBe(0o700);
    expect(fs.statSync(path.join(cfg, 'server.env')).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.join(cfg, 'master.key')).mode & 0o777).toBe(0o600);
    expect(fs.readFileSync(path.join(cfg, 'master.key'))).toHaveLength(32);
    const before = fs.readFileSync(path.join(cfg, 'server.env'), 'utf8');
    const o2 = io();
    runInit(o2, { homeDir: home });
    expect(fs.readFileSync(path.join(cfg, 'server.env'), 'utf8')).toBe(before);
    expect(o2.lines.join('\n')).toContain('덮어쓰지 않음');
    expect(loadServerEnv({ homeDir: home }).PORT).toBe(8720);
  });

  it('check는 항목별 통과·실패를 출력하고 실패가 있으면 1을 돌려준다', async () => {
    const home = fs.mkdtempSync(path.join(getTestRoot().root, 'home-'));
    runInit(io(), {
      homeDir: home,
      dataRoot: path.join(home, 'data'),
      systemRepoPath: path.join(home, 'repo'),
    });
    fs.mkdirSync(path.join(home, 'repo', '.git'), { recursive: true });
    const ok = (name: string) => ({ name, ok: true, version: '1', message: null });
    const base = {
      homeDir: home,
      loadEnv: () => loadServerEnv({ homeDir: home }),
      loadKey: () => undefined,
      tools: { check: () => Promise.resolve([ok('git')]) },
      sandbox: () => Promise.resolve({ ok: true, failures: [], reason: null }),
      runs: () => Promise.resolve(false),
      buildInfo: () => ({ commit: 'c'.repeat(40), builtAt: 't', dirty: false }),
      headCommit: () => Promise.resolve('c'.repeat(40)),
    };
    const good = io();
    expect(await runCheck(good, base)).toBe(0);
    expect(good.lines.join('\n')).toContain('[통과] 서비스 권한: sudo -n true');

    const bad = io();
    const code = await runCheck(bad, {
      ...base,
      sandbox: () =>
        Promise.resolve({ ok: false, failures: ['server.env'], reason: '샌드박스 실패' }),
      runs: (c) => Promise.resolve(c === 'sudo'),
    });
    expect(code).toBe(1);
    const text = bad.lines.join('\n');
    expect(text).toContain('[실패] 샌드박스');
    expect(text).toContain('[실패] 서비스 권한: sudo -n true');
  });
});

describe('deploy 파일(02 8.3절)', () => {
  it('devserver.service는 02 8.3절 값을 가진다', () => {
    const text = fs.readFileSync(
      path.resolve(__dirname, '../../../../deploy/devserver.service'),
      'utf8',
    );
    for (const l of [
      'Type=notify',
      'NotifyAccess=all',
      'WatchdogSec=60',
      'Restart=always',
      'RestartSec=5',
      'TimeoutStopSec=30',
      'KillMode=control-group',
      'NoNewPrivileges=yes',
    ]) {
      expect(text).toContain(l);
    }
  });
});
