import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDb } from '../../src/db/client.js';
import { runMigrations } from '../../src/db/migrate.js';
import { scaleFromEnv, seedDeps, seedLoadData } from './seed.js';

// `npm run seed:load [DB 파일 경로]`: 기준 부하 DB를 만든다(17 6.2절). 기본 경로는 임시 폴더 안이며 운영 DB 경로는 거부한다.

const target =
  process.argv[2] ?? path.join(os.tmpdir(), 'devserver-load', 'data', 'db', 'devserver.sqlite');
const resolved = path.resolve(target);
if (/[\\/]apps[\\/]devserver[\\/]/.test(resolved) || resolved.startsWith('/var/')) {
  throw new Error(`운영 DB로 보이는 경로에는 부하 데이터를 만들지 않습니다: ${resolved}`);
}
if (fs.existsSync(resolved) && fs.statSync(resolved).size > 0) {
  throw new Error(`이미 있는 DB 파일에는 쓰지 않습니다. 먼저 지우세요: ${resolved}`);
}
const handle = openDb({ file: resolved });
await runMigrations(handle);
const scale = scaleFromEnv();
const r = seedLoadData(seedDeps(handle.db), scale, { folderRoot: path.dirname(resolved) });
handle.close();
process.stdout.write(
  `부하 데이터 생성 완료: ${resolved}\n프로젝트 ${r.projects}·티켓 ${r.tickets}·코멘트 ${r.comments}·run ${r.runs} (${Math.round(r.elapsedMs / 1000)}초)\n`,
);
