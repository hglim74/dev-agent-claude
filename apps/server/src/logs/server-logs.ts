import fs from 'node:fs/promises';
import path from 'node:path';
import type { Masker } from '../config/secrets/index.js';
import { findLogFile, readLogText } from './files.js';

// 12 11.3절 `GET /system/logs`·`/system/logs/download`: 서버·접근·프론트 오류 로그(LOG-1·2·8) 조회.
// 파일은 `<dataRoot>/logs/server/<종류>-YYYYMMDD[-N].jsonl[.gz]`(14 3.1절).

export const LOG_SOURCES = ['server', 'access', 'client'] as const;
export type LogSource = (typeof LOG_SOURCES)[number];

const LEVEL_RANK: Record<string, number> = {
  fatal: 0,
  error: 1,
  warn: 2,
  info: 3,
  debug: 4,
  trace: 5,
};

export const MAX_LOG_RANGE_MS = 7 * 86_400_000;
export const DEFAULT_LOG_LIMIT = 200;
export const MAX_LOG_LIMIT = 1000;

export interface LogFileRef {
  name: string;
  /** `YYYYMMDD` */
  date: string;
  seq: number;
}

/** 종류별 로그 파일(압축 여부 무관)을 최신순으로 나열한다. */
export async function listLogFiles(dataRoot: string, source: LogSource): Promise<LogFileRef[]> {
  const dir = path.join(dataRoot, 'logs', 'server');
  let names: string[] = [];
  try {
    names = await fs.readdir(dir);
  } catch {
    return [];
  }
  const re = new RegExp(`^(${source}-(\\d{8})(?:-(\\d+))?\\.jsonl)(?:\\.gz)?$`);
  const seen = new Map<string, LogFileRef>();
  for (const n of names) {
    const m = re.exec(n);
    if (m) seen.set(m[1]!, { name: m[1]!, date: m[2]!, seq: m[3] ? Number(m[3]) : 1 });
  }
  return [...seen.values()].sort((a, b) =>
    a.date === b.date ? b.seq - a.seq : b.date.localeCompare(a.date),
  );
}

export const utcDay = (ms: number): string =>
  new Date(ms).toISOString().slice(0, 10).replaceAll('-', '');

export interface LogQuery {
  source: LogSource;
  level?: string;
  requestId?: string;
  runId?: string;
  ticketKey?: string;
  from?: number;
  to?: number;
  limit: number;
  /** 이전 쪽의 마지막 위치(파일 이름, 파일 안 줄 번호). 이보다 오래된 줄부터 */
  after?: { file: string; line: number };
}

export interface LogQueryResult {
  items: Record<string, unknown>[];
  next: { file: string; line: number } | null;
}

function matches(obj: Record<string, unknown>, q: LogQuery): boolean {
  if (q.level !== undefined) {
    const want = LEVEL_RANK[q.level];
    const have = LEVEL_RANK[String(obj.level)];
    // 지정한 수준 이상(더 심각한) 줄만
    if (want === undefined || have === undefined || have > want) return false;
  }
  if (q.requestId !== undefined && obj.requestId !== q.requestId) return false;
  if (q.runId !== undefined && obj.runId !== q.runId) return false;
  if (q.ticketKey !== undefined && obj.ticketKey !== q.ticketKey) return false;
  const t = typeof obj.time === 'number' ? obj.time : null;
  if (q.from !== undefined && (t === null || t < q.from)) return false;
  if (q.to !== undefined && (t === null || t > q.to)) return false;
  return true;
}

/** 조건에 맞는 줄을 최신순으로 `limit`건 읽는다. */
export async function queryServerLogs(
  dataRoot: string,
  q: LogQuery,
  masker?: Masker,
): Promise<LogQueryResult> {
  let files = await listLogFiles(dataRoot, q.source);
  const fromDay = q.from !== undefined ? utcDay(q.from) : null;
  const toDay = q.to !== undefined ? utcDay(q.to) : null;
  files = files.filter(
    (f) => (fromDay === null || f.date >= fromDay) && (toDay === null || f.date <= toDay),
  );
  const afterIdx = q.after ? files.findIndex((f) => f.name === q.after!.file) : -1;
  if (q.after && afterIdx >= 0) files = files.slice(afterIdx);

  const items: Record<string, unknown>[] = [];
  for (const f of files) {
    const found = await findLogFile(path.join(dataRoot, 'logs', 'server', f.name));
    if (!found) continue;
    const text = (await readLogText(found)).toString('utf8');
    const lines = text.split('\n');
    if (lines[lines.length - 1] === '') lines.pop();
    let i = lines.length - 1;
    if (q.after && f.name === q.after.file) i = Math.min(i, q.after.line - 1);
    for (; i >= 0; i--) {
      let obj: Record<string, unknown>;
      try {
        obj = JSON.parse(lines[i]!) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (!matches(obj, q)) continue;
      if (items.length >= q.limit) return { items, next: { file: f.name, line: i + 1 } };
      items.push(masker ? masker.maskValue(obj) : obj);
    }
  }
  return { items, next: null };
}

/** 하루치 파일(여러 `-N` 조각 포함)을 이어 붙여 gzip으로 돌려준다. 없으면 null. */
export async function readDayLog(
  dataRoot: string,
  source: LogSource,
  date: string,
  masker?: Masker,
): Promise<Buffer | null> {
  const files = (await listLogFiles(dataRoot, source)).filter((f) => f.date === date).reverse();
  if (files.length === 0) return null;
  const chunks: Buffer[] = [];
  for (const f of files) {
    const found = await findLogFile(path.join(dataRoot, 'logs', 'server', f.name));
    if (!found) continue;
    const text = (await readLogText(found)).toString('utf8');
    chunks.push(Buffer.from(masker ? masker.mask(text) : text, 'utf8'));
  }
  return chunks.length === 0 ? null : Buffer.concat(chunks);
}
