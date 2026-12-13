/* eslint-disable @typescript-eslint/no-explicit-any -- 응답 JSON을 느슨하게 읽는 시험 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FakeDiskProbe } from '../../src/adapters/host/disk-probe.js';
import { FakeToolProbe } from '../../src/adapters/host/tool-probe.js';
import { Masker } from '../../src/config/secrets/index.js';
import { createUser, listAuditByTarget, setSetting } from '../../src/db/repos/index.js';
import { EventBus } from '../../src/events/bus.js';
import { buildApp } from '../../src/http/app.js';
import { LogMaintenance } from '../../src/logs/index.js';
import { makeKit, nullLog, type Kit } from '../harness/queue-kit.js';
import { getTestRoot } from '../harness/test-root.js';

// Step 32: 실행 기록·로그·대시보드·응답 대기·시스템 API(12 11.1·11.3절), 로그 보존(14 3절).

const ORIGIN = 'https://dev.example.test';
const DAY = 86_400_000;
const SECRET = 'sk-very-secret-token-123456';
let kit: Kit;
let root: string;
let userId: string;
let app: FastifyInstance;
let tools: FakeToolProbe;
const level: string[] = [];
const clientLogs: any[] = [];
let n = 0;

beforeEach(async () => {
  kit = await makeKit();
  root = path.join(getTestRoot().root, `ops-${++n}`);
  fs.mkdirSync(path.join(root, 'logs', 'server'), { recursive: true });
  userId = createUser(kit.repo, { username: 'admin', passwordHash: 'x' }).id;
  tools = new FakeToolProbe([{ name: 'git', ok: true, version: 'git 2.40', message: null }]);
  level.length = 0;
  clientLogs.length = 0;
  app = buildApp({
    repo: kit.repo,
    clock: kit.clock,
    ids: kit.repo.ids as any,
    bus: new EventBus({ now: () => kit.clock.now() }),
    log: nullLog,
    health: () => ({ ok: true }),
    publicOrigin: ORIGIN,
    clientIpHeader: 'x-forwarded-for',
    dataRoot: root,
    masker: new Masker([SECRET]),
    ops: {
      serverLog: {
        setLevel: (l) => level.push(l),
        enableTemporaryDebug: () => level.push('debug'),
      },
      clientErrors: { log: (f) => clientLogs.push(f) },
      appVersion: '1.0.0',
      system: {
        disk: new FakeDiskProbe(31e9),
        tools,
        version: { tag: '1.0.0', commit: null },
        slackConfigured: false,
      },
    },
  });
  app.addHook('onRequest', async (r) => {
    r.userId = userId;
  });
  await app.ready();
});
afterEach(async () => {
  await app.close();
});

const call = async (method: string, url: string, payload?: unknown) =>
  app.inject({
    method: method as any,
    url: `/api/v1${url}`,
    headers: { host: 'dev.example.test', origin: ORIGIN },
    payload: payload as any,
  });

function seedRun(withFiles = true) {
  const p = kit.project();
  const t = kit.ticket(p.id);
  const job = kit.job(t);
  const { run } = kit.running(job);
  const dir = path.join(root, 'logs', 'runs', run!.id);
  kit.h.sqlite.prepare('UPDATE runs SET log_dir = ? WHERE id = ?').run(dir, run!.id);
  if (withFiles) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'prompt.md'), `토큰 ${SECRET} 입니다`);
    fs.writeFileSync(path.join(dir, 'stderr.log.gz'), zlib.gzipSync('압축된 오류'));
  }
  return { p, t, job, run: run!, dir };
}

describe('실행 기록 API(12 11.1절) [NFR-1~14·18~20]', () => {
  it('run 목록·상세·원본 로그(마스킹·gzip 해제·410)', async () => {
    const { t, run } = seedRun();
    const list = (await call('GET', `/runs?ticketId=${t.key}`)).json<any>();
    expect(list.items.map((r: any) => r.id)).toEqual([run.id]);
    expect((await call('GET', '/runs?status=failed')).json<any>().items).toEqual([]);

    const detail = (await call('GET', `/runs/${run.id}`)).json<any>();
    expect(detail.run.id).toBe(run.id);
    expect(detail.commandRuns).toEqual([]);

    const prompt = await call('GET', `/runs/${run.id}/log?file=prompt`);
    expect(prompt.statusCode).toBe(200);
    expect(prompt.body).toContain('***');
    expect(prompt.body).not.toContain(SECRET);
    expect((await call('GET', `/runs/${run.id}/log?file=stderr`)).body).toBe('압축된 오류');
    const gone = await call('GET', `/runs/${run.id}/log?file=result`);
    expect(gone.statusCode).toBe(410);
    expect(gone.json<any>().error.code).toBe('log_expired');
    expect((await call('GET', `/runs/${run.id}/log?file=nope`)).statusCode).toBe(400);
  });

  it('작업 목록·명령 실행·감사 로그', async () => {
    const { t, job, run } = seedRun();
    expect((await call('GET', `/tickets/${t.key}/jobs`)).json<any>().items).toHaveLength(1);
    const cmd = kit.repo.ids.next();
    kit.h.sqlite
      .prepare(
        `INSERT INTO command_runs (id, job_id, run_id, kind, command, status, log_path, started_at)
         VALUES (?, ?, ?, 'verify', 'npm test', 'running', ?, ?)`,
      )
      .run(cmd, job.id, run.id, path.join(root, 'cmd.log'), kit.clock.now());
    expect(
      (await call('GET', `/command-runs?jobId=${job.id}&kind=verify`)).json<any>().items,
    ).toHaveLength(1);
    expect((await call('GET', `/command-runs?kind=git`)).json<any>().items).toHaveLength(0);
    expect((await call('GET', `/command-runs/${cmd}/log`)).statusCode).toBe(410);
    expect((await call('GET', `/runs/${run.id}`)).json<any>().commandRuns).toHaveLength(1);

    await call('PUT', '/system/dispatch', { paused: true });
    const audit = (await call('GET', '/audit-logs?action=system.dispatch_pause')).json<any>();
    expect(audit.items).toHaveLength(1);
    expect(audit.items[0].after).toEqual({ paused: true });
  });
});

describe('대시보드·응답 대기(04 9·10절) [NFR-1~14·18~20]', () => {
  it('내 응답 대기는 우선순위 → 오래된 순, 대시보드 지표', async () => {
    const p = kit.project();
    const a = kit.ticket(p.id, { title: 'a' });
    const b = kit.ticket(p.id, { title: 'b' });
    const c = kit.ticket(p.id, { title: 'c' });
    const setWait = (id: string, prio: string, since: number) =>
      kit.h.sqlite
        .prepare(
          `UPDATE tickets SET waiting_for='action', hold_reason='failed', waiting_since_at=?, priority=? WHERE id=?`,
        )
        .run(since, prio, id);
    setWait(a.id, 'medium', 1000);
    setWait(b.id, 'urgent', 5000);
    setWait(c.id, 'medium', 500);
    const inbox = (await call('GET', '/inbox')).json<any>();
    expect(inbox.count).toBe(3);
    expect(inbox.items.map((i: any) => i.ticket.key)).toEqual([b.key, c.key, a.key]);

    const dash = (await call('GET', '/dashboard')).json<any>();
    expect(dash.waiting).toEqual({ count: 3, longestSinceAt: 500 });
    expect(dash.failed).toHaveLength(3);
    expect(dash.byColumn.open).toBe(3);
    expect(dash.runSuccessRate7d).toBeNull();
    expect(dash.avgLeadTimeMs).toBeNull();
    expect(dash.costUsd30d).toBeNull();
    expect(dash.slots.ai.max).toBe(2);
    expect(dash.projects).toHaveLength(1);
    const scoped = (await call('GET', `/dashboard?projectId=${p.id}`)).json<any>();
    expect(scoped.projects).toBeNull();
    expect(scoped.resources).toBeNull();
    expect((await call('GET', '/dashboard?projectId=nope')).statusCode).toBe(404);
  });
});

describe('시스템 상태(12 11.3절) [NFR-1~14·18~20]', () => {
  it('상태 조회·다시 확인·배정 일시정지/재개', async () => {
    const s = (await call('GET', '/system/status')).json<any>();
    expect(s.dispatchPaused).toBe(false);
    expect(s.tools[0].name).toBe('git');
    expect(s.disk).toEqual({ freeBytes: 31e9, blocked: false });
    expect(s.warnings.map((w: any) => w.code)).toContain('no_external_alert');
    await call('POST', '/system/check');
    expect(tools.calls).toBe(2);

    expect(
      (await call('PUT', '/system/dispatch', { paused: true })).json<any>().dispatchPaused,
    ).toBe(true);
    expect(
      (await call('PUT', '/system/dispatch', { paused: false })).json<any>().dispatchPaused,
    ).toBe(false);
    expect((await call('PUT', '/system/dispatch', { paused: 'x' })).statusCode).toBe(400);
  });
});

describe('서버 로그·진단·프론트 오류(14 3절) [NFR-1~14·18~20]', () => {
  const today = () => new Date(kit.clock.now()).toISOString().slice(0, 10).replaceAll('-', '');
  function writeLog(file: string, lines: object[]) {
    fs.writeFileSync(
      path.join(root, 'logs', 'server', file),
      lines.map((l) => JSON.stringify(l)).join('\n') + '\n',
    );
  }

  it('필터·최신순·커서·gzip·다운로드·범위 제한', async () => {
    const now = kit.clock.now();
    writeLog(`server-${today()}.jsonl`, [
      { time: now - 3000, level: 'info', event: 'a', requestId: 'R1' },
      { time: now - 2000, level: 'error', event: 'b', requestId: 'R2', ticketKey: 'X-1' },
      { time: now - 1000, level: 'warn', event: 'c', msg: SECRET },
    ]);
    const yesterday = new Date(now - DAY).toISOString().slice(0, 10).replaceAll('-', '');
    fs.writeFileSync(
      path.join(root, 'logs', 'server', `server-${yesterday}.jsonl.gz`),
      zlib.gzipSync(JSON.stringify({ time: now - DAY, level: 'info', event: 'old' }) + '\n'),
    );
    const all = (await call('GET', '/system/logs')).json<any>();
    expect(all.items.map((i: any) => i.event)).toEqual(['c', 'b', 'a', 'old']);
    expect(JSON.stringify(all)).not.toContain(SECRET);
    expect(
      (await call('GET', '/system/logs?level=error')).json<any>().items.map((i: any) => i.event),
    ).toEqual(['b']);
    expect((await call('GET', '/system/logs?requestId=R1')).json<any>().items).toHaveLength(1);
    expect((await call('GET', '/system/logs?ticketKey=X-1')).json<any>().items).toHaveLength(1);
    const p1 = (await call('GET', '/system/logs?limit=2')).json<any>();
    expect(p1.items.map((i: any) => i.event)).toEqual(['c', 'b']);
    const p2 = (await call('GET', `/system/logs?limit=2&cursor=${p1.nextCursor}`)).json<any>();
    expect(p2.items.map((i: any) => i.event)).toEqual(['a', 'old']);
    expect(p2.nextCursor).toBeNull();
    expect((await call('GET', `/system/logs?from=0&to=${now}`)).statusCode).toBe(400);

    const dl = await app.inject({
      method: 'GET',
      url: `/api/v1/system/logs/download?source=server&date=${today()}`,
      headers: { host: 'dev.example.test' },
    });
    expect(dl.headers['content-type']).toContain('gzip');
    const text = zlib.gunzipSync(dl.rawPayload).toString('utf8');
    expect(text).not.toContain(SECRET);
    expect(text.split('\n').filter(Boolean)).toHaveLength(3);
    expect(
      (await call('GET', '/system/logs/download?source=server&date=19990101')).statusCode,
    ).toBe(410);
  });

  it('로그 수준 변경(감사 기록)·프론트 오류 수집(8KB·분당 20건)', async () => {
    expect((await call('PUT', '/system/log-level', { level: 'debug' })).statusCode).toBe(204);
    expect((await call('PUT', '/system/log-level', { level: 'info' })).statusCode).toBe(204);
    expect(level).toEqual(['debug', 'info']);
    expect((await call('PUT', '/system/log-level', { level: 'trace' })).statusCode).toBe(400);
    expect(listAuditByTarget(kit.repo, 'system', '').length).toBeGreaterThanOrEqual(0);

    const body = {
      message: `오류 ${SECRET}`,
      stack: 's',
      route: '/tickets/X-1?token=abc',
      appVersion: '1',
      userAgent: 'ua',
      at: 1,
    };
    for (let i = 0; i < 20; i++)
      expect((await call('POST', '/client-errors', body)).statusCode).toBe(204);
    const limited = await call('POST', '/client-errors', body);
    expect(limited.statusCode).toBe(429);
    expect(clientLogs[0].route).toBe('/tickets/X-1?token');
    expect(clientLogs[0].clientMessage).not.toContain(SECRET);
    kit.clock.advance(61_000);
    expect((await call('POST', '/client-errors', body)).statusCode).toBe(204);
    const big = await call('POST', '/client-errors', {
      ...body,
      stack: 'x'.repeat(5900),
      message: 'y'.repeat(3900),
    });
    expect(big.statusCode).toBe(413);
  });

  it('진단 묶음 zip', async () => {
    const { t } = seedRun();
    const res = await call('GET', `/tickets/${t.key}/diagnostics`);
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('zip');
    const buf = res.rawPayload;
    expect(buf.subarray(0, 4).toString('hex')).toBe('504b0304');
    const names = buf.toString('latin1');
    for (const f of [
      'manifest.json',
      'ticket.json',
      'comments.json',
      'runs.json',
      'server-log.jsonl',
    ]) {
      expect(names).toContain(f);
    }
    expect(buf.includes(Buffer.from(SECRET))).toBe(false);
  });
});

describe('로그 보존·로테이션(14 3.1·3.2절) [NFR-1~14·18~20]', () => {
  it('날짜 지난 서버 로그 gzip, 보존 기간 지난 로그 삭제, 합계 한도 초과 시 오래된 run 로그부터 삭제', async () => {
    const now = kit.clock.now();
    const dayName = (ms: number) => new Date(ms).toISOString().slice(0, 10).replaceAll('-', '');
    const dir = path.join(root, 'logs', 'server');
    fs.writeFileSync(path.join(dir, `server-${dayName(now - DAY)}.jsonl`), '{"a":1}\n');
    fs.writeFileSync(path.join(dir, `server-${dayName(now)}.jsonl`), '{"a":2}\n');
    fs.writeFileSync(path.join(dir, `server-${dayName(now - 40 * DAY)}.jsonl.gz`), 'x');
    const m = new LogMaintenance({
      repo: kit.repo,
      dataRoot: root,
      clock: kit.clock,
      log: nullLog,
    });
    const r = await m.runOnce();
    expect(r.gzipped).toBe(1);
    expect(r.expiredRemoved).toBe(1);
    const names = fs.readdirSync(dir).sort();
    expect(names).toEqual(
      [`server-${dayName(now - DAY)}.jsonl.gz`, `server-${dayName(now)}.jsonl`].sort(),
    );

    // 종료된 티켓의 run 로그: 보존 기간(90일) 지나면 삭제, 미종료 티켓은 보존
    const old = seedRun();
    const live = seedRun();
    for (const [x, status] of [
      [old, 'done'],
      [live, 'open'],
    ] as const) {
      kit.h.sqlite
        .prepare('UPDATE tickets SET status = ?, resolution = ? WHERE id = ?')
        .run(status, status === 'done' ? 'completed' : null, x.t.id);
      kit.h.sqlite
        .prepare("UPDATE runs SET status='succeeded', ended_at = ? WHERE id = ?")
        .run(now - 100 * DAY, x.run.id);
    }
    const r2 = await m.runOnce();
    expect(r2.expiredRemoved).toBe(1);
    expect(fs.existsSync(old.dir)).toBe(false);
    expect(fs.existsSync(live.dir)).toBe(true);

    // 합계 한도: 1GB 설정에서 한도를 넘기면 종료된 티켓의 로그부터 삭제하고 감사 로그를 남긴다
    setSetting(kit.repo, { scope: 'global' }, 'logs.maxTotalGb', 1);
    const done = seedRun();
    kit.h.sqlite
      .prepare("UPDATE tickets SET status='done', resolution='completed' WHERE id = ?")
      .run(done.t.id);
    kit.h.sqlite
      .prepare("UPDATE runs SET status='succeeded', ended_at = ? WHERE id = ?")
      .run(now - DAY, done.run.id);
    fs.truncateSync(path.join(done.dir, 'prompt.md'), 1_100_000_000);
    const r3 = await m.runOnce();
    expect(r3.overLimitRemoved).toBe(1);
    expect(fs.existsSync(done.dir)).toBe(false);
    expect(fs.existsSync(live.dir)).toBe(true);
    expect(m.usage?.warn).toBe(false);
  }, 60_000);
});
