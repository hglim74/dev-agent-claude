import fs from 'node:fs';
import path from 'node:path';
import type { Sqlite } from '../db/client.js';
import {
  copyTreeIncremental,
  describeFiles,
  dirSize,
  mkPrivateDir,
  readManifest,
  writeManifest,
} from './files.js';
import { formatStamp, parseStamp, selectRemove } from './retention.js';
import {
  DB_FILE_NAME,
  MANIFEST_NAME,
  RETENTION,
  type BackupEntry,
  type BackupKind,
  type Manifest,
  type RetentionRule,
} from './types.js';

// 백업 폴더 배치: `<backup.dir>/<kind>/<UTC 시각>/(내용 + manifest.json)`.
// 비밀 파일과 `master.key`는 여기 들어오지 않는다(14 7.1절). 호출자가 원본 경로를 정하므로 그 안에
// `master.key`·`server.env`가 있으면 복사하지 않고 건너뛴다(방어선).

const NEVER_COPY = new Set(['master.key', 'server.env', 'claude.env']);

export interface SnapshotMeta {
  serverVersion: string;
  migrationCount: number;
}

export function kindDir(root: string, kind: BackupKind | 'bundles'): string {
  return path.join(root, kind);
}

export function listSnapshots(root: string, kind: BackupKind): BackupEntry[] {
  const base = kindDir(root, kind);
  if (!fs.existsSync(base)) return [];
  const out: BackupEntry[] = [];
  for (const e of fs.readdirSync(base, { withFileTypes: true })) {
    if (!e.isDirectory()) continue;
    const at = parseStamp(e.name);
    if (at === null) continue;
    const dir = path.join(base, e.name);
    out.push({ kind, name: e.name, dir, createdAt: at, sizeBytes: dirSize(dir) });
  }
  return out.sort((a, b) => a.createdAt - b.createdAt);
}

export function latestSnapshot(root: string, kind: BackupKind): BackupEntry | null {
  return listSnapshots(root, kind).at(-1) ?? null;
}

/** 이름이 같은 스냅샷이 이미 있으면 1초씩 미뤄 겹치지 않게 한다. */
function freshDir(base: string, now: number): { dir: string; name: string } {
  mkPrivateDir(base);
  let t = now;
  for (;;) {
    const name = formatStamp(t);
    const dir = path.join(base, name);
    if (!fs.existsSync(dir)) return { dir, name };
    t += 1000;
  }
}

function finish(dir: string, kind: BackupKind, now: number, meta: SnapshotMeta): Manifest {
  const m: Manifest = {
    kind,
    createdAt: new Date(now).toISOString(),
    serverVersion: meta.serverVersion,
    migrationCount: meta.migrationCount,
    files: describeFiles(dir),
  };
  writeManifest(dir, m);
  return m;
}

/** SQLite online backup API로 DB를 복사한다(파일 복사 금지). 권한 600. */
export async function snapshotDb(
  root: string,
  sqlite: Sqlite,
  now: number,
  meta: SnapshotMeta,
): Promise<BackupEntry> {
  const { dir, name } = freshDir(kindDir(root, 'db'), now);
  const tmp = `${dir}.partial`;
  fs.rmSync(tmp, { recursive: true, force: true });
  mkPrivateDir(tmp);
  try {
    const file = path.join(tmp, DB_FILE_NAME);
    await sqlite.backup(file);
    fs.chmodSync(file, 0o600);
    finish(tmp, 'db', now, meta);
    fs.renameSync(tmp, dir);
  } catch (e) {
    fs.rmSync(tmp, { recursive: true, force: true });
    throw e;
  }
  return { kind: 'db', name, dir, createdAt: now, sizeBytes: dirSize(dir) };
}

/** 폴더 사본(첨부·빌드 산출물). 직전 스냅샷과 같은 파일은 하드링크한다. 원본이 없으면 빈 스냅샷. */
export function snapshotTree(
  root: string,
  kind: 'attachments' | 'artifacts',
  source: string,
  now: number,
  meta: SnapshotMeta,
): BackupEntry {
  const prev = latestSnapshot(root, kind);
  const { dir, name } = freshDir(kindDir(root, kind), now);
  const tmp = `${dir}.partial`;
  fs.rmSync(tmp, { recursive: true, force: true });
  try {
    if (fs.existsSync(source)) copyTreeIncremental(source, tmp, prev?.dir ?? null);
    else mkPrivateDir(tmp);
    for (const f of describeFiles(tmp)) {
      if (NEVER_COPY.has(path.basename(f.path))) fs.rmSync(path.join(tmp, f.path));
    }
    finish(tmp, kind, now, meta);
    fs.renameSync(tmp, dir);
  } catch (e) {
    fs.rmSync(tmp, { recursive: true, force: true });
    throw e;
  }
  return { kind, name, dir, createdAt: now, sizeBytes: dirSize(dir) };
}

/** 스냅샷 `src`를 다른 위치(외부 백업)에 같은 이름으로 복사한다. 이미 있으면 건너뛴다. */
export function mirrorSnapshot(entry: BackupEntry, externalRoot: string): string {
  const base = kindDir(externalRoot, entry.kind);
  mkPrivateDir(externalRoot);
  mkPrivateDir(base);
  const dest = path.join(base, entry.name);
  if (fs.existsSync(dest)) return dest;
  const prev = latestSnapshot(externalRoot, entry.kind);
  const tmp = `${dest}.partial`;
  fs.rmSync(tmp, { recursive: true, force: true });
  copyTreeIncremental(entry.dir, tmp, prev?.dir ?? null);
  const src = path.join(entry.dir, MANIFEST_NAME);
  fs.copyFileSync(src, path.join(tmp, MANIFEST_NAME));
  fs.chmodSync(path.join(tmp, MANIFEST_NAME), 0o600);
  fs.renameSync(tmp, dest);
  return dest;
}

export function pruneSnapshots(root: string, kind: BackupKind, rule: RetentionRule): string[] {
  const names = listSnapshots(root, kind).map((e) => e.name);
  const gone = selectRemove(names, rule);
  for (const n of gone)
    fs.rmSync(path.join(kindDir(root, kind), n), { recursive: true, force: true });
  return gone;
}

export function retentionFor(kind: BackupKind): RetentionRule {
  return RETENTION[kind];
}

export { readManifest };
