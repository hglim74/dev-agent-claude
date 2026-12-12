#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { SystemClock } from '../adapters/host/clock.js';
import { UlidGen } from '../adapters/host/id-gen.js';
import { loadServerEnv } from '../config/index.js';
import { openDb } from '../db/client.js';
import { runMigrations } from '../db/migrate.js';
import { runAdminCommand, type AdminIo } from './admin.js';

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
  if (argv[0] !== 'admin') {
    io.err('사용법: devserver admin <create|reset-password|reset-2fa|unlock>');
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
  const dbDir = path.join(dataRoot, 'db');
  fs.mkdirSync(dbDir, { recursive: true, mode: 0o700 });
  const db = openDb({ file: path.join(dbDir, 'devserver.sqlite') });
  try {
    await runMigrations(db);
    return await runAdminCommand(argv.slice(1), io, { db: db.db, clock, ids: new UlidGen(clock) });
  } finally {
    db.close();
  }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void main().then((code) => process.exit(code));
}
