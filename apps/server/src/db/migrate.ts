import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { type DbHandle } from './client.js';

// 07 5절: 기동 시 미적용 마이그레이션을 순서대로 적용한다. 적용할 것이 있으면 먼저 백업 훅을 부르고,
// 훅이 실패하면 적용하지 않고 오류를 던진다(기동 중단). 코드가 모르는 마이그레이션이 DB에 있으면 거부한다(6번).

export const MIGRATIONS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'migrations');

interface JournalEntry {
  idx: number;
  when: number;
  tag: string;
}

export function readJournal(dir: string = MIGRATIONS_DIR): JournalEntry[] {
  const raw = fs.readFileSync(path.join(dir, 'meta', '_journal.json'), 'utf8');
  return (JSON.parse(raw) as { entries: JournalEntry[] }).entries;
}

/** DB에 적용된 마이그레이션의 created_at(= 저널 when) 목록. 기록 테이블이 없으면 빈 배열. */
export function appliedMigrationTimes(handle: DbHandle): number[] {
  const exists = handle.sqlite
    .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='__drizzle_migrations'")
    .get();
  if (!exists) return [];
  return (
    handle.sqlite.prepare('SELECT created_at FROM __drizzle_migrations').all() as {
      created_at: number;
    }[]
  ).map((r) => Number(r.created_at));
}

export interface MigrateOptions {
  /** 적용할 것이 있을 때, 적용 전에 호출(SQLite online backup 등). 던지면 적용하지 않는다. */
  beforeApply?: (info: { pending: string[] }) => void | Promise<void>;
  migrationsFolder?: string;
}

export interface MigrateResult {
  applied: string[];
}

export async function runMigrations(
  handle: DbHandle,
  opts: MigrateOptions = {},
): Promise<MigrateResult> {
  const dir = opts.migrationsFolder ?? MIGRATIONS_DIR;
  const journal = readJournal(dir);
  const known = new Set(journal.map((e) => e.when));
  const applied = appliedMigrationTimes(handle);
  if (applied.some((t) => !known.has(t))) {
    throw new Error(
      'DB에 이 코드가 모르는 마이그레이션이 있습니다(구버전 실행). 기동을 거부합니다.',
    );
  }
  const done = new Set(applied);
  const pending = journal.filter((e) => !done.has(e.when)).map((e) => e.tag);
  if (pending.length === 0) return { applied: [] };
  if (opts.beforeApply) await opts.beforeApply({ pending });
  // 테이블 재작성(07 5절 4번)은 foreign_keys=OFF에서 해야 한다. PRAGMA는 트랜잭션 안에서 효과가 없으므로
  // drizzle의 트랜잭션 밖에서 끄고, 적용 뒤 foreign_key_check가 0행이어야 한다(아니면 기동 중단).
  handle.sqlite.pragma('foreign_keys = OFF');
  try {
    migrate(handle.db, { migrationsFolder: dir });
    const violations = handle.sqlite.pragma('foreign_key_check') as unknown[];
    if (violations.length > 0) {
      throw new Error(
        `마이그레이션 후 외래키 검사에 실패했습니다(${violations.length}건). 백업을 복원하세요.`,
      );
    }
  } finally {
    handle.sqlite.pragma('foreign_keys = ON');
  }
  return { applied: pending };
}
