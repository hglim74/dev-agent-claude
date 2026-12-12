import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { FakeClock } from '../adapters/host/clock.js';
import { Masker, MASK, MASK_FAILED } from '../config/secrets/mask.js';
import { getTestRoot } from '../../test/harness/test-root.js';
import {
  RotatingFileWriter,
  TEMP_DEBUG_MS,
  createAccessLogger,
  createClientErrorLogger,
  createServerLogger,
  fitLogLine,
  getLogContext,
  runWithLogContext,
  sanitizeAccessPath,
  utcDateStamp,
  type JsonlLoggerOptions,
} from './index.js';

let n = 0;
function setup(extra: Partial<JsonlLoggerOptions> = {}) {
  const dataRoot = path.join(getTestRoot().root, 'logging-unit', String(++n));
  const clock = new FakeClock(Date.UTC(2026, 11, 12, 10, 0, 0));
  const masker = new Masker(['known-secret-value-xyz']);
  const o: JsonlLoggerOptions = {
    dataRoot,
    level: 'info',
    clock,
    masker,
    appVersion: '1.0.0',
    bootId: '01BOOT',
    ...extra,
  };
  const dir = path.join(dataRoot, 'logs', 'server');
  const lines = (name: string) =>
    fs
      .readFileSync(path.join(dir, name), 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as Record<string, unknown>);
  return { o, clock, dir, dataRoot, lines, masker };
}

describe('서버 로그(LOG-1)', () => {
  it('공통 필드·파일 이름·권한을 지킨다', () => {
    const t = setup();
    const log = createServerLogger(t.o);
    log
      .module('queue')
      .info('job.queued', '작업이 등록되었습니다.', { jobId: 'J1', durationMs: 5 });
    log.close();
    const [line] = t.lines('server-20261212.jsonl');
    expect(line).toMatchObject({
      time: Date.UTC(2026, 11, 12, 10, 0, 0),
      level: 'info',
      event: 'job.queued',
      msg: '작업이 등록되었습니다.',
      module: 'queue',
      appVersion: '1.0.0',
      bootId: '01BOOT',
      jobId: 'J1',
      durationMs: 5,
    });
    expect(fs.statSync(path.join(t.dir, 'server-20261212.jsonl')).mode & 0o777).toBe(0o600);
    expect(fs.statSync(t.dir).mode & 0o777).toBe(0o700);
    expect(fs.statSync(path.join(t.dataRoot, 'logs')).mode & 0o777).toBe(0o700);
  });

  it('레벨 기준: info 기본이면 debug는 쓰지 않고, 각 레벨 라벨이 문자열이다', () => {
    const t = setup();
    const log = createServerLogger(t.o);
    const m = log.module('http');
    m.debug('a.debug', 'd');
    m.info('a.info', 'i');
    m.warn('a.warn', 'w');
    m.error('a.error', 'e');
    m.fatal('a.fatal', 'f');
    log.close();
    expect(t.lines('server-20261212.jsonl').map((l) => l.level)).toEqual([
      'info',
      'warn',
      'error',
      'fatal',
    ]);
  });

  it('err는 type·message·stack으로 직렬화되고 마스킹된다', () => {
    const t = setup();
    const log = createServerLogger(t.o);
    log.module('db').error('db.failed', '실패', { err: new Error('token ghp_' + 'A'.repeat(30)) });
    log.close();
    const [line] = t.lines('server-20261212.jsonl');
    const err = line!.err as { type: string; message: string; stack: string };
    expect(err.type).toBe('Error');
    expect(err.message).toBe(`token ${MASK}`);
    expect(err.stack).not.toContain('AAAAAAAAAAAAAAAAAAAA');
  });

  it('AsyncLocalStorage 컨텍스트가 비동기 경계를 넘어 모든 줄에 붙는다', async () => {
    const t = setup();
    const log = createServerLogger(t.o);
    const m = log.module('engine');
    await runWithLogContext({ requestId: 'R1', projectSlug: 'shop' }, async () => {
      await Promise.resolve();
      await runWithLogContext({ jobId: 'J1', runId: undefined }, async () => {
        await new Promise((r) => setImmediate(r));
        m.info('run.started', '시작');
        expect(getLogContext()).toEqual({ requestId: 'R1', projectSlug: 'shop', jobId: 'J1' });
      });
      m.info('after', '밖');
    });
    m.info('outside', '컨텍스트 없음');
    log.close();
    const l = t.lines('server-20261212.jsonl');
    expect(l[0]).toMatchObject({ requestId: 'R1', projectSlug: 'shop', jobId: 'J1' });
    expect(l[1]).toMatchObject({ requestId: 'R1' });
    expect(l[1]).not.toHaveProperty('jobId');
    expect(l[2]).not.toHaveProperty('requestId');
    expect(getLogContext()).toEqual({});
  });

  it('debug를 켜면 60분 뒤 기본 레벨로 돌아온다(다시 켜면 시간을 새로 센다)', () => {
    const t = setup();
    const log = createServerLogger(t.o);
    expect(log.level).toBe('info');
    log.enableTemporaryDebug();
    expect(log.level).toBe('debug');
    t.clock.advance(TEMP_DEBUG_MS - 1000);
    log.enableTemporaryDebug();
    t.clock.advance(TEMP_DEBUG_MS - 1000);
    expect(log.level).toBe('debug');
    t.clock.advance(1000);
    expect(log.level).toBe('info');
    log.module('http').debug('x.debug', '안 보임');
    log.setLevel('warn');
    expect(log.level).toBe('warn');
    log.enableTemporaryDebug();
    log.setLevel('error'); // 수동 변경은 타이머를 취소
    t.clock.advance(TEMP_DEBUG_MS);
    expect(log.level).toBe('error');
    expect(log.baseLevel).toBe('info');
    log.close();
  });

  it('필드로 event·module을 덮어쓸 수 없다', () => {
    const t = setup();
    const log = createServerLogger(t.o);
    log.module('queue').info('real.event', 'm', { event: 'fake', module: 'fake' });
    log.close();
    expect(t.lines('server-20261212.jsonl')[0]).toMatchObject({
      event: 'real.event',
      module: 'queue',
    });
  });

  it('fatal·error와 기동·종료 줄만 stdout에도 낸다', () => {
    const out: string[] = [];
    const t = setup({ stdout: { write: (s) => out.push(s) } });
    const log = createServerLogger(t.o);
    const m = log.module('http');
    m.info('server.started', '기동');
    m.info('job.queued', '일반');
    m.error('x.failed', '오류');
    m.fatal('boot.fatal', '치명');
    m.info('server.stopping', '종료 중');
    log.close();
    expect(out.map((l) => (JSON.parse(l) as { event: string }).event)).toEqual([
      'server.started',
      'x.failed',
      'boot.fatal',
      'server.stopping',
    ]);
  });
});

describe('마스킹(SEC-32·NFR-3)', () => {
  it('메시지·필드·중첩 객체의 비밀값을 파일에 쓰기 전에 가린다', () => {
    const t = setup();
    const log = createServerLogger(t.o);
    const tok = 'ghp_' + 'Z9y8X7w6V5u4T3s2R1q0P9o8';
    log.module('adapters').warn('git.failed', `push 실패 ${tok}`, {
      stderr: `remote: https://bob:hunter22pw@github.com failed`,
      nested: { known: 'known-secret-value-xyz', password: 'pw', list: [tok] },
      headers: { Authorization: 'Bearer ' + 'q'.repeat(30), Cookie: 'sid=abc' },
    });
    log.close();
    const raw = fs.readFileSync(path.join(t.dir, 'server-20261212.jsonl'), 'utf8');
    for (const s of [tok, 'hunter22pw', 'known-secret-value-xyz', 'qqqqqqqqqq', 'sid=abc']) {
      expect(raw).not.toContain(s);
    }
    const [line] = t.lines('server-20261212.jsonl');
    expect(line!.msg).toBe(`push 실패 ${MASK}`);
  });

  it('JSON 문자열 안의 Slack Webhook URL을 가려도 JSON이 깨지지 않는다', () => {
    const t = setup();
    const log = createServerLogger(t.o);
    log.module('adapters').info('slack.sent', 'x', {
      url: 'https://hooks.slack.com/services/T0/B0/XXXXXXXX',
      after: 'kept',
    });
    log.close();
    const [line] = t.lines('server-20261212.jsonl');
    expect(line).toMatchObject({ url: MASK, after: 'kept' });
  });

  it('마스킹 중 예외가 나면 그 줄을 [마스킹 실패로 생략]으로 바꾼다', () => {
    const t = setup();
    t.masker.maskValue = () => {
      throw new Error('boom');
    };
    const log = createServerLogger(t.o);
    log.module('http').info('x.y', 'secret-in-message');
    log.close();
    const raw = fs.readFileSync(path.join(t.dir, 'server-20261212.jsonl'), 'utf8');
    expect(raw).not.toContain('secret-in-message');
    expect(JSON.parse(raw.trim())).toMatchObject({ msg: MASK_FAILED, event: 'log.mask_failed' });
  });
});

describe('한 줄 16KB 제한', () => {
  it('초과하면 큰 필드를 줄이고 truncated: true를 붙이며 핵심 필드는 보존한다', () => {
    const t = setup();
    const log = createServerLogger(t.o);
    log.module('engine').error('big.event', '큰 줄', {
      body: 'x'.repeat(40_000),
      err: new Error('e'.repeat(30_000)),
      arr: Array.from({ length: 5000 }, (_, i) => `item-${i}`),
    });
    log.close();
    const raw = fs.readFileSync(path.join(t.dir, 'server-20261212.jsonl'), 'utf8').trimEnd();
    expect(Buffer.byteLength(raw)).toBeLessThanOrEqual(16 * 1024);
    const line = JSON.parse(raw) as Record<string, unknown>;
    expect(line).toMatchObject({
      truncated: true,
      event: 'big.event',
      module: 'engine',
      level: 'error',
    });
  });

  it('fitLogLine: 작으면 그대로, 줄여도 안 맞으면 보호 필드만 남긴다', () => {
    expect(fitLogLine({ a: 1 })).toBe('{"a":1}');
    const out = fitLogLine(
      { event: 'e', level: 'info', time: 1, module: 'm', msg: 'x'.repeat(200) },
      150,
    );
    expect(Buffer.byteLength(out)).toBeLessThanOrEqual(150);
    expect(JSON.parse(out)).toMatchObject({ event: 'e', truncated: true });
    const hopeless = fitLogLine({ event: 'e'.repeat(500), time: 1 }, 100);
    expect(JSON.parse(hopeless)).toMatchObject({ truncated: true });
    // 문자열이 아닌 큰 값도 줄인다
    const small = fitLogLine(
      { event: 'e', list: Array.from({ length: 100 }, () => 'abcdefghij') },
      200,
    );
    expect(JSON.parse(small)).toMatchObject({ list: '[생략]', truncated: true });
  });
});

describe('로테이션(14 3.1절)', () => {
  it('UTC 날짜가 바뀌면 새 파일을 쓴다', () => {
    const t = setup();
    const log = createServerLogger(t.o);
    const m = log.module('http');
    m.info('a.b', '1');
    t.clock.advance(14 * 3600 * 1000); // 다음 날 00:00 UTC
    m.info('a.b', '2');
    log.close();
    expect(fs.readdirSync(t.dir).sort()).toEqual([
      'server-20261212.jsonl',
      'server-20261213.jsonl',
    ]);
    expect(utcDateStamp(Date.UTC(2026, 0, 5))).toBe('20260105');
  });

  it('크기 한도를 넘으면 -2, -3 접미 파일로 넘어가고 재시작 후 마지막 파일에 이어 쓴다', () => {
    const t = setup({ maxFileBytes: 400 });
    const w = () =>
      new RotatingFileWriter({ dir: t.dir, prefix: 'server', clock: t.clock, maxBytes: 400 });
    fs.mkdirSync(t.dir, { recursive: true });
    const a = w();
    for (let i = 0; i < 9; i++) a.write(JSON.stringify({ i, pad: 'p'.repeat(100) }));
    a.close();
    const names = fs.readdirSync(t.dir).sort();
    expect(names).toEqual([
      'server-20261212-2.jsonl',
      'server-20261212-3.jsonl',
      'server-20261212.jsonl',
    ]);
    const b = w();
    b.write('{"again":1}');
    expect(b.currentFile.endsWith('server-20261212-3.jsonl')).toBe(true);
    b.close();
    expect(fs.readFileSync(path.join(t.dir, 'server-20261212-3.jsonl'), 'utf8')).toContain('again');
    for (const f of names) expect(fs.statSync(path.join(t.dir, f)).mode & 0o777).toBe(0o600);
  });

  it('하나가 한도보다 커도 빈 파일에는 그대로 쓴다', () => {
    const t = setup();
    fs.mkdirSync(t.dir, { recursive: true });
    const w = new RotatingFileWriter({ dir: t.dir, prefix: 'x', clock: t.clock, maxBytes: 10 });
    w.write('y'.repeat(50));
    w.close();
    expect(fs.readdirSync(t.dir)).toEqual(['x-20261212.jsonl']);
  });
});

describe('접근 로그(LOG-2)·프론트 오류 로그(LOG-8)', () => {
  it('쿼리 문자열은 키만 남긴다', () => {
    expect(sanitizeAccessPath('/api/v1/x?token=abc&page=2&=z&flag')).toBe(
      '/api/v1/x?token&page&flag',
    );
    expect(sanitizeAccessPath('/api/v1/x?')).toBe('/api/v1/x');
    expect(sanitizeAccessPath('/api/v1/x')).toBe('/api/v1/x');
  });

  it('요청마다 1줄을 access-YYYYMMDD.jsonl에 쓴다(5xx는 error)', () => {
    const t = setup();
    const log = createAccessLogger(t.o);
    log.log({
      method: 'GET',
      url: '/api/v1/tickets?secret=hunter2value',
      status: 200,
      durationMs: 12,
      ip: '1.2.3.4',
      requestId: 'R1',
    });
    log.log({
      method: 'POST',
      url: '/api/v1/x',
      status: 500,
      durationMs: 3,
      ip: '1.2.3.4',
      requestId: 'R2',
    });
    expect(log.currentFile.endsWith('access-20261212.jsonl')).toBe(true);
    log.close();
    const l = t.lines('access-20261212.jsonl');
    expect(l[0]).toMatchObject({
      event: 'http.request',
      module: 'http',
      method: 'GET',
      path: '/api/v1/tickets?secret',
      status: 200,
      durationMs: 12,
      ip: '1.2.3.4',
      requestId: 'R1',
      level: 'info',
    });
    expect(l[1]).toMatchObject({ level: 'error', status: 500 });
    expect(JSON.stringify(l)).not.toContain('hunter2value');
  });

  it('프론트 오류는 client-YYYYMMDD.jsonl에 마스킹해서 쓴다', () => {
    const t = setup();
    const log = createClientErrorLogger(t.o);
    log.log({ message: 'boom ghp_' + 'k'.repeat(30), url: '/ticket/1' });
    log.log({ message: 'x' }, '직접 지정한 문구');
    expect(log.currentFile.endsWith('client-20261212.jsonl')).toBe(true);
    log.close();
    const l = t.lines('client-20261212.jsonl');
    expect(l[0]).toMatchObject({ event: 'client.error', level: 'warn', message: `boom ${MASK}` });
    expect(l[1]!.msg).toBe('직접 지정한 문구');
  });
});
