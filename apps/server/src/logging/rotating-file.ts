import fs from 'node:fs';
import path from 'node:path';
import type { Clock } from '../adapters/host/clock.js';

// 14 3.1절: 날짜(UTC)마다, 또는 100MB를 넘으면 `-2`, `-3` 접미로 새 파일. 폴더 700, 파일 600.
// 다음 날 gzip·보존 기간 삭제는 일일 정리(07 6절)가 맡는다.

export const DEFAULT_MAX_FILE_BYTES = 100 * 1024 * 1024;

export interface RotatingFileOptions {
  dir: string;
  /** `server` → `server-YYYYMMDD.jsonl` */
  prefix: string;
  clock: Clock;
  maxBytes?: number;
}

export function utcDateStamp(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10).replaceAll('-', '');
}

export function ensurePrivateDir(dir: string, upTo: string): void {
  // upTo(포함)부터 dir까지 만들어진 폴더를 700으로 맞춘다.
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  let cur = dir;
  for (;;) {
    fs.chmodSync(cur, 0o700);
    if (cur === upTo) break;
    const parent = path.dirname(cur);
    if (parent === cur || path.relative(upTo, cur).startsWith('..')) break;
    cur = parent;
  }
}

export class RotatingFileWriter {
  private fd: number | null = null;
  private date = '';
  private seq = 1;
  private size = 0;
  private readonly maxBytes: number;

  constructor(private readonly opts: RotatingFileOptions) {
    this.maxBytes = opts.maxBytes ?? DEFAULT_MAX_FILE_BYTES;
  }

  get currentFile(): string {
    return this.fileFor(this.date, this.seq);
  }

  private fileFor(date: string, seq: number): string {
    const name =
      seq === 1 ? `${this.opts.prefix}-${date}.jsonl` : `${this.opts.prefix}-${date}-${seq}.jsonl`;
    return path.join(this.opts.dir, name);
  }

  private closeFd(): void {
    if (this.fd !== null) {
      fs.closeSync(this.fd);
      this.fd = null;
    }
  }

  private open(date: string, seq: number): void {
    this.closeFd();
    fs.mkdirSync(this.opts.dir, { recursive: true, mode: 0o700 });
    const file = this.fileFor(date, seq);
    this.fd = fs.openSync(file, 'a', 0o600);
    fs.fchmodSync(this.fd, 0o600);
    this.date = date;
    this.seq = seq;
    this.size = fs.fstatSync(this.fd).size;
  }

  /** 재시작 후 같은 날의 가장 큰 접미 번호 파일부터 이어 쓴다. */
  private highestSeq(date: string): number {
    let max = 1;
    const re = new RegExp(`^${this.opts.prefix}-${date}(?:-(\\d+))?\\.jsonl$`);
    let names: string[] = [];
    try {
      names = fs.readdirSync(this.opts.dir);
    } catch {
      return 1;
    }
    for (const n of names) {
      const m = re.exec(n);
      if (m) max = Math.max(max, m[1] ? Number(m[1]) : 1);
    }
    return max;
  }

  /** `line`은 줄바꿈 없는 한 줄. 줄바꿈은 여기서 붙인다. */
  write(line: string): void {
    const data = Buffer.from(`${line}\n`, 'utf8');
    const date = utcDateStamp(this.opts.clock.now());
    if (this.fd === null || date !== this.date) this.open(date, this.highestSeq(date));
    if (this.size > 0 && this.size + data.length > this.maxBytes) this.open(date, this.seq + 1);
    fs.writeSync(this.fd as number, data);
    this.size += data.length;
  }

  close(): void {
    this.closeFd();
  }
}
