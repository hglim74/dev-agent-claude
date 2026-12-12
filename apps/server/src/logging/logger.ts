import path from 'node:path';
import pino from 'pino';
import type { Clock, TimerHandle } from '../adapters/host/clock.js';
import { MASK_FAILED, type Masker } from '../config/secrets/mask.js';
import { getLogContext } from './context.js';
import { fitLogLine } from './fit-line.js';
import { ensurePrivateDir, RotatingFileWriter } from './rotating-file.js';

// 14 1·2절: LOG-1(서버)·LOG-2(접근)·LOG-8(프론트 오류)은 pino JSON Lines.
// 저장 위치는 `<dataRoot>/logs/server/<종류>-YYYYMMDD.jsonl`, 모든 줄은 쓰기 전에 SEC-32로 마스킹한다.

export const LOG_LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace'] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

export const LOG_MODULES = [
  'http',
  'queue',
  'engine',
  'workflows',
  'adapters',
  'db',
  'resources',
  'cleanup',
  'selfheal',
  'update',
] as const;
export type LogModule = (typeof LOG_MODULES)[number];

/** `debug`는 켠 지 60분 뒤 기본 레벨로 자동 복귀한다(14 2.3절). */
export const TEMP_DEBUG_MS = 60 * 60 * 1000;

export type LogKind = 'server' | 'access' | 'client';

export interface JsonlLoggerOptions {
  dataRoot: string;
  level: LogLevel;
  clock: Clock;
  masker: Masker;
  appVersion: string;
  bootId: string;
  maxFileBytes?: number;
  maxLineBytes?: number;
  /** 서버 로그의 fatal·error와 기동·종료 줄을 journal용으로 stdout에도 낸다(14 3.1절). */
  stdout?: { write(s: string): unknown };
}

export interface LogFields {
  [key: string]: unknown;
}

export interface ModuleLogger {
  fatal(event: string, msg: string, fields?: LogFields): void;
  error(event: string, msg: string, fields?: LogFields): void;
  warn(event: string, msg: string, fields?: LogFields): void;
  info(event: string, msg: string, fields?: LogFields): void;
  debug(event: string, msg: string, fields?: LogFields): void;
}

const STDOUT_EVENT = /^server\.(starting|started|stopping|stopped)$/;

/** pino의 한 줄(JSON)을 받아 마스킹·16KB 제한 후 파일에 쓰는 대상 */
class MaskingSink {
  readonly writer: RotatingFileWriter;
  private reportedFailure = false;

  constructor(
    private readonly kind: LogKind,
    private readonly o: JsonlLoggerOptions,
  ) {
    const logsDir = path.join(o.dataRoot, 'logs');
    const dir = path.join(logsDir, 'server');
    ensurePrivateDir(dir, o.dataRoot);
    this.writer = new RotatingFileWriter({
      dir,
      prefix: kind,
      clock: o.clock,
      maxBytes: o.maxFileBytes,
    });
  }

  write(raw: string): void {
    let line: string;
    let obj: Record<string, unknown> | null = null;
    try {
      obj = JSON.parse(raw) as Record<string, unknown>;
      const masked = this.o.masker.maskValue(obj);
      line = fitLogLine(masked, this.o.maxLineBytes);
    } catch {
      line = JSON.stringify({
        time: this.o.clock.now(),
        level: 'warn',
        event: 'log.mask_failed',
        msg: MASK_FAILED,
        module: 'adapters',
        appVersion: this.o.appVersion,
        bootId: this.o.bootId,
      });
      obj = null;
    }
    try {
      this.writer.write(line);
    } catch (e) {
      // 로그 쓰기 실패가 서버를 멈추면 안 된다. 한 번만 stderr에 알린다.
      if (!this.reportedFailure) {
        this.reportedFailure = true;
        process.stderr.write(`로그 파일 쓰기 실패: ${(e as Error).message}\n`);
      }
    }
    if (this.kind === 'server' && this.o.stdout && obj) {
      const level = obj.level;
      const event = typeof obj.event === 'string' ? obj.event : '';
      if (level === 'fatal' || level === 'error' || STDOUT_EVENT.test(event)) {
        this.o.stdout.write(`${line}\n`);
      }
    }
  }
}

function createPino(kind: LogKind, o: JsonlLoggerOptions): { log: pino.Logger; sink: MaskingSink } {
  const sink = new MaskingSink(kind, o);
  const log = pino(
    {
      level: o.level,
      base: { appVersion: o.appVersion, bootId: o.bootId },
      messageKey: 'msg',
      timestamp: () => `,"time":${o.clock.now()}`,
      formatters: { level: (label) => ({ level: label }) },
      serializers: { err: pino.stdSerializers.err },
      mixin: () => ({ ...getLogContext() }),
    },
    sink as unknown as pino.DestinationStream,
  );
  return { log, sink };
}

export interface ServerLogger {
  /** 영역별 로거. `module` 필드가 항상 붙는다. */
  module(name: LogModule): ModuleLogger;
  readonly level: LogLevel;
  setLevel(level: LogLevel): void;
  /** `debug`를 켜고 60분 뒤 기본 레벨로 되돌린다. 이미 켜져 있으면 시간을 다시 센다. */
  enableTemporaryDebug(): void;
  readonly baseLevel: LogLevel;
  readonly currentFile: string;
  close(): void;
}

function moduleLogger(log: pino.Logger, name: LogModule): ModuleLogger {
  const at =
    (level: Exclude<LogLevel, 'trace'>) =>
    (event: string, msg: string, fields: LogFields = {}): void => {
      log[level]({ ...fields, module: name, event }, msg);
    };
  return {
    fatal: at('fatal'),
    error: at('error'),
    warn: at('warn'),
    info: at('info'),
    debug: at('debug'),
  };
}

/** LOG-1: 서버 로그 */
export function createServerLogger(o: JsonlLoggerOptions): ServerLogger {
  const { log, sink } = createPino('server', o);
  let timer: TimerHandle | null = null;
  const stopTimer = (): void => {
    timer?.cancel();
    timer = null;
  };
  return {
    module: (name) => moduleLogger(log, name),
    get level() {
      return log.level as LogLevel;
    },
    baseLevel: o.level,
    setLevel(level) {
      stopTimer();
      log.level = level;
    },
    enableTemporaryDebug() {
      stopTimer();
      log.level = 'debug';
      timer = o.clock.setTimer(() => {
        timer = null;
        log.level = o.level;
      }, TEMP_DEBUG_MS);
    },
    get currentFile() {
      return sink.writer.currentFile;
    },
    close() {
      stopTimer();
      sink.writer.close();
    },
  };
}

export interface AccessEntry {
  method: string;
  /** 쿼리 문자열이 붙어 있어도 된다. 키만 남긴다. */
  url: string;
  status: number;
  durationMs: number;
  ip: string;
  requestId: string;
}

/** 쿼리 문자열은 키만 남긴다(14 2.4절): `/a?token=x&page=2` → `/a?token&page` */
export function sanitizeAccessPath(url: string): string {
  const q = url.indexOf('?');
  if (q < 0) return url;
  const keys = url
    .slice(q + 1)
    .split('&')
    .map((kv) => kv.split('=')[0] ?? '')
    .filter((k) => k !== '');
  return keys.length === 0 ? url.slice(0, q) : `${url.slice(0, q)}?${keys.join('&')}`;
}

export interface AccessLogger {
  log(entry: AccessEntry): void;
  readonly currentFile: string;
  close(): void;
}

/** LOG-2: API 접근 로그. 요청·응답 본문과 Authorization·Cookie·X-CSRF-Token 헤더는 받지 않는다. */
export function createAccessLogger(o: JsonlLoggerOptions): AccessLogger {
  const { log, sink } = createPino('access', o);
  return {
    log(e) {
      const level = e.status >= 500 ? 'error' : 'info';
      log[level](
        {
          module: 'http',
          event: 'http.request',
          method: e.method,
          path: sanitizeAccessPath(e.url),
          status: e.status,
          durationMs: e.durationMs,
          ip: e.ip,
          requestId: e.requestId,
        },
        `${e.method} ${e.status}`,
      );
    },
    get currentFile() {
      return sink.writer.currentFile;
    },
    close: () => sink.writer.close(),
  };
}

export interface ClientErrorLogger {
  log(fields: LogFields, msg?: string): void;
  readonly currentFile: string;
  close(): void;
}

/** LOG-8: 프론트 오류. 입력란 값과 URL 쿼리 문자열은 호출자가 담지 않는다(`sanitizeAccessPath` 사용). */
export function createClientErrorLogger(o: JsonlLoggerOptions): ClientErrorLogger {
  const { log, sink } = createPino('client', o);
  return {
    log(fields, msg = '브라우저 오류가 보고되었습니다.') {
      log.warn({ ...fields, module: 'http', event: 'client.error' }, msg);
    },
    get currentFile() {
      return sink.writer.currentFile;
    },
    close: () => sink.writer.close(),
  };
}
