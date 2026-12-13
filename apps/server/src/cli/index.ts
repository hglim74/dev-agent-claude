#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { SystemClock } from '../adapters/host/clock.js';
import { UlidGen } from '../adapters/host/id-gen.js';
import { loadServerEnv } from '../config/index.js';
import { openDb } from '../db/client.js';
import { runMigrations } from '../db/migrate.js';
import { ExecGitBundler } from '../adapters/process/git-bundle.js';
import { BackupService } from '../backup/service.js';
import { listProjects } from '../db/repos/projects.js';
import { loadEffectiveSettings } from '../config/index.js';
import { ADMIN_USAGE, runAdminCommand, type AdminIo } from './admin.js';
import { runCheck } from './check.js';
import { parseInitArgs, runInit } from './init.js';
import { OPS_COMMANDS, runOpsCommand } from './ops.js';

// `devserver admin <명령>` 진입점. `server.env`의 `DATA_ROOT` DB를 직접 연다(서버 프로세스와 같은 파일).

function ask(label: string, hidden: boolean): Promise<string> {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    terminal: true,
  });
  return new Promise((resolve) => {
    if (hidden) {
      const w = rl as unknown as { _writeToOutput: (s: string) => void };
      w._writeToOutput = (s: string): void => {
        if (s.includes(label)) process.stdout.write(s);
      };
    }
    rl.question(label, (answer) => {
      rl.close();
      if (hidden) process.stdout.write('\n');
      resolve(answer);
    });
  });
}

const io: AdminIo = {
  out: (l) => process.stdout.write(`${l}\n`),
  err: (l) => process.stderr.write(`${l}\n`),
  prompt: (l) => ask(l, false),
  promptSecret: (l) => ask(l, true),
};

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  if (argv[0] === 'init') return runInit(io, parseInitArgs(argv.slice(1)));
  if (argv[0] === 'check') return runCheck(io, { local: argv.includes('--local') });
  if (argv[0] !== 'admin') {
    io.err(`사용법: devserver init | check | admin <명령>\n${ADMIN_USAGE}`);
    return 2;
  }
  let dataRoot: string;
  try {
    dataRoot = loadServerEnv().DATA_ROOT;
  } catch (e) {
    io.err(`설정 오류: ${(e as Error).message}`);
    return 1;
  }
  const clock = new SystemClock();
  const sub = argv[1];
  // 복원·배정 제어는 DB를 마이그레이션하지 않고 직접 다룬다(서버가 멈춘 상태에서도 동작).
  if (sub && sub !== 'backup' && (OPS_COMMANDS as readonly string[]).includes(sub)) {
    return runOpsCommand(argv.slice(1), io, { dataRoot, clock });
  }
  const dbDir = path.join(dataRoot, 'db');
  fs.mkdirSync(dbDir, { recursive: true, mode: 0o700 });
  const db = openDb({ file: path.join(dbDir, 'devserver.sqlite') });
  try {
    await runMigrations(db);
    const deps = { db: db.db, clock, ids: new UlidGen(clock) };
    if (sub === 'backup') {
      const homeDir = os.homedir();
      const setting = (k: 'backup.dir' | 'backup.externalDir'): string | null => {
        const v = loadEffectiveSettings(deps, { dataRoot, homeDir }).values[k];
        return typeof v === 'string' && v !== '' ? v : null;
      };
      return await runOpsCommand(argv.slice(1), io, {
        dataRoot,
        clock,
        backup: () =>
          new BackupService({
            repo: deps,
            sqlite: db.sqlite,
            clock,
            dataRoot,
            backupDir: () => setting('backup.dir') ?? path.join(dataRoot, 'backups'),
            externalDir: () => setting('backup.externalDir'),
            serverVersion: '0.0.0',
            migrationCount: () =>
              (
                db.sqlite.prepare('SELECT count(*) AS n FROM __drizzle_migrations').get() as {
                  n: number;
                }
              ).n,
            projects: () => listProjects(deps).map((p) => ({ slug: p.slug, path: p.folderPath })),
            bundler: new ExecGitBundler(),
          }),
      });
    }
    return await runAdminCommand(argv.slice(1), io, deps);
  } finally {
    db.close();
  }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void main().then((code) => process.exit(code));
}
