import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { readManifest, sha256File, mkPrivateDir } from './files.js';
import { formatStamp } from './retention.js';
import { DB_FILE_NAME, type Manifest } from './types.js';

// 14 7.2·7.3절: 복구 절차 A(같은 호스트)의 3~4단계와 `restore-check`. 서버 중지(1)·시작(6)은 사람이 한다.

export class RestoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RestoreError';
  }
}

export interface VerifyResult {
  manifest: Manifest;
  dbFile: string;
  integrity: string;
  rowCounts: Record<string, number>;
}

/** 백업 폴더(또는 그 안의 .sqlite 파일) → DB 파일 경로와 manifest 폴더 */
function resolveBackup(target: string): { dir: string; dbFile: string } {
  const st = fs.statSync(target, { throwIfNoEntry: false });
  if (!st) throw new RestoreError(`백업을 찾을 수 없습니다: ${target}`);
  if (st.isDirectory()) return { dir: target, dbFile: path.join(target, DB_FILE_NAME) };
  return { dir: path.dirname(target), dbFile: target };
}

export function integrityCheck(file: string): {
  integrity: string;
  rowCounts: Record<string, number>;
} {
  const sqlite = new Database(file, { readonly: true });
  try {
    const rows = sqlite.pragma('integrity_check') as { integrity_check: string }[];
    const integrity = rows.map((r) => r.integrity_check).join('; ');
    const rowCounts: Record<string, number> = {};
    const tables = sqlite
      .prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
      )
      .all() as { name: string }[];
    for (const t of tables) {
      const n = sqlite
        .prepare(`SELECT count(*) AS n FROM "${t.name.replace(/"/g, '""')}"`)
        .get() as {
        n: number;
      };
      rowCounts[t.name] = n.n;
    }
    return { integrity, rowCounts };
  } finally {
    sqlite.close();
  }
}

/** SHA-256을 manifest와 대조하고 `integrity_check`를 확인한다. 하나라도 어긋나면 RestoreError. */
export function verifyDbBackup(target: string): VerifyResult {
  const { dir, dbFile } = resolveBackup(target);
  const manifest = readManifest(dir);
  if (manifest.kind !== 'db') throw new RestoreError('DB 백업이 아닙니다.');
  const entry = manifest.files.find((f) => f.path === DB_FILE_NAME);
  if (!entry) throw new RestoreError('manifest에 DB 파일이 없습니다.');
  if (!fs.existsSync(dbFile)) throw new RestoreError(`DB 파일이 없습니다: ${dbFile}`);
  if (sha256File(dbFile) !== entry.sha256) {
    throw new RestoreError('SHA-256이 manifest와 다릅니다(백업이 손상되었거나 바뀌었습니다).');
  }
  const { integrity, rowCounts } = integrityCheck(dbFile);
  if (integrity !== 'ok') throw new RestoreError(`integrity_check 실패: ${integrity}`);
  return { manifest, dbFile, integrity, rowCounts };
}

/** 임시 위치에 풀어(원본은 건드리지 않음) 검증한다. */
export function restoreCheck(target: string, tmpBase: string = os.tmpdir()): VerifyResult {
  const { dbFile } = resolveBackup(target);
  const tmp = fs.mkdtempSync(path.join(tmpBase, 'devserver-restore-check-'));
  try {
    // 원본 폴더를 그대로 검증하되, 열기 부작용(WAL 생성)을 막으려고 임시 사본으로 integrity를 본다.
    const copy = path.join(tmp, DB_FILE_NAME);
    fs.copyFileSync(dbFile, copy);
    fs.chmodSync(copy, 0o600);
    const v = verifyDbBackup(target);
    const again = integrityCheck(copy);
    return { ...v, integrity: again.integrity, rowCounts: again.rowCounts };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

export interface RestoreResult {
  brokenDir: string | null;
  dbFile: string;
  manifest: Manifest;
}

/**
 * 절차 A의 2~4단계: 현재 `db/`를 `db.broken-<UTC시각>/`으로 옮기고(`-wal`·`-shm` 포함, 지우지 않음)
 * 검증된 백업을 `db/devserver.sqlite`(권한 600)로 복사한다. 서버가 실행 중이면 호출하지 않는다.
 */
export function restoreDb(dataRoot: string, target: string, now: number): RestoreResult {
  const v = verifyDbBackup(target);
  const dbDir = path.join(dataRoot, 'db');
  let brokenDir: string | null = null;
  if (fs.existsSync(dbDir)) {
    // 같은 초에 다시 복원해도 이전 것을 덮어쓰지 않도록 번호를 붙인다.
    const base = path.join(dataRoot, `db.broken-${formatStamp(now)}`);
    brokenDir = base;
    for (let n = 2; fs.existsSync(brokenDir); n++) brokenDir = `${base}-${n}`;
    fs.renameSync(dbDir, brokenDir);
  }
  mkPrivateDir(dbDir);
  const dest = path.join(dbDir, DB_FILE_NAME);
  fs.copyFileSync(v.dbFile, dest);
  fs.chmodSync(dest, 0o600);
  return { brokenDir, dbFile: dest, manifest: v.manifest };
}

/** 7.3절: 복구 직후 배정을 멈춘 상태로 만들고 백업 시각을 시스템 알림용으로 남긴다. */
export function markRestored(dbFile: string, manifest: Manifest, now: number): void {
  const sqlite = new Database(dbFile);
  try {
    const up = sqlite.prepare(
      'INSERT INTO server_state (key, value_json, updated_at) VALUES (?, ?, ?) ' +
        'ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at',
    );
    up.run('dispatch_paused', JSON.stringify({ on: true }), now);
    up.run(
      'restore_notice',
      JSON.stringify({ backupAt: manifest.createdAt, restoredAt: now, acknowledged: false }),
      now,
    );
  } finally {
    sqlite.close();
  }
}
