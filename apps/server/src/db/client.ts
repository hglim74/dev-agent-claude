import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { drizzle, type BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import * as schema from './schema/index.js';

// 07 1절: 연결마다 foreign_keys=ON, busy_timeout=5000, synchronous=FULL, WAL. 파일 권한 600.

export type Sqlite = Database.Database;
export type Db = BetterSQLite3Database<typeof schema>;

export interface DbHandle {
  sqlite: Sqlite;
  db: Db;
  close(): void;
}

export interface OpenDbOptions {
  /** DB 파일 경로. ':memory:'도 허용(시험). */
  file: string;
  readonly?: boolean;
}

export function applyPragmas(sqlite: Sqlite, file: string): void {
  if (file !== ':memory:') sqlite.pragma('journal_mode = WAL');
  sqlite.pragma('foreign_keys = ON');
  sqlite.pragma('busy_timeout = 5000');
  sqlite.pragma('synchronous = FULL');
}

export function openDb(opts: OpenDbOptions): DbHandle {
  const { file } = opts;
  if (file !== ':memory:') {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (!fs.existsSync(file)) fs.closeSync(fs.openSync(file, 'a', 0o600));
    fs.chmodSync(file, 0o600);
  }
  const sqlite = new Database(file, { readonly: opts.readonly ?? false });
  applyPragmas(sqlite, file);
  const db = drizzle(sqlite, { schema });
  return { sqlite, db, close: () => sqlite.close() };
}
