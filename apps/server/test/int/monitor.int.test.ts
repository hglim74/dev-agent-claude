/* eslint-disable @typescript-eslint/no-explicit-any -- CommonJS 모듈을 느슨하게 다룬다 */
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { getTestRoot } from '../harness/test-root.js';

// Step 52: devserver-monitor(21 9절) 시험. 서버 중단 3분 → Slack 1회, 30분마다 재알림, 복구 시 outage.json 종료.

const require = createRequire(import.meta.url);
const monitor = require('../../../../deploy/updater/monitor.js') as any;
const lib = require('../../../../deploy/updater/lib.js') as any;

const MIN = 60_000;
let seq = 0;
let cfg: any;
let now: number;
let healthy: boolean;
let unit: string;
let slack: string[];
let deps: any;

const outageFile = (): string => path.join(cfg.updateDir, 'outage.json');

function setup(env: Record<string, string> = {}): void {
  seq += 1;
  const root = path.join(getTestRoot().root, 'monitor', String(seq));
  fs.mkdirSync(path.join(root, 'data', 'update'), { recursive: true });
  cfg = lib.loadConfig({
    HOME: root,
    DEVSERVER_CONFIG_DIR: path.join(root, 'cfg'),
    DATA_ROOT: path.join(root, 'data'),
    DEVSERVER_APP_ROOT: path.join(root, 'app'),
    ...env,
  });
  fs.mkdirSync(path.join(cfg.releasesDir, 'devserver-v1.4.2'), { recursive: true });
  fs.symlinkSync(path.join(cfg.releasesDir, 'devserver-v1.4.2'), cfg.currentLink);
  now = 1_700_000_000_000;
  healthy = true;
  unit = 'active';
  slack = [];
  deps = {
    now: () => now,
    health: async () => healthy,
    unitState: async () => unit,
    slack: async (t: string) => {
      slack.push(t);
      return true;
    },
  };
}

async function tick(n = 1): Promise<string> {
  let last = '';
  for (let i = 0; i < n; i++) {
    last = (await monitor.runMonitor(cfg, deps)).action;
    now += MIN;
  }
  return last;
}

function writeFatal(line: string): void {
  const dir = path.join(cfg.dataRoot, 'logs', 'server');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'server-20261212.jsonl'),
    `${JSON.stringify({ level: 'info', message: 'ok' })}\nnot json\n${JSON.stringify({ level: 'fatal', message: line })}\n`,
  );
}

beforeEach(() => setup());

describe('monitor: 서버 중단 감시(21 9절)', () => {
  it('정상이면 아무것도 하지 않는다', async () => {
    expect(await tick(5)).toBe('ok');
    expect(slack).toEqual([]);
    expect(fs.existsSync(outageFile())).toBe(false);
  });

  it('연속 3회 실패하면 Slack을 즉시 1회 보내고 outage.json을 쓴다', async () => {
    writeFatal('데이터베이스를 열 수 없습니다 token=abc123secret');
    healthy = false;
    expect(await tick()).toBe('fail_counted');
    expect(await tick()).toBe('fail_counted');
    expect(slack).toEqual([]);
    expect(await tick()).toBe('notified');
    expect(slack).toHaveLength(1);
    expect(slack[0]).toContain('devserver-v1.4.2');
    expect(slack[0]).toContain('데이터베이스를 열 수 없습니다');
    expect(slack[0]).not.toContain('abc123secret');
    expect(slack[0]).toContain('15 8.2절');
    const o = lib.readJson(outageFile());
    expect(o).toMatchObject({
      version: 1,
      endedAt: null,
      runningVersion: 'devserver-v1.4.2',
    });
    expect(o.startedAt).toBe(1_700_000_000_000);
    expect(o.lastFatal).not.toContain('abc123secret');
  });

  it('중간에 한 번 성공하면 연속 횟수가 처음부터 다시 센다', async () => {
    healthy = false;
    await tick(2);
    healthy = true;
    await tick();
    healthy = false;
    await tick(2);
    expect(slack).toEqual([]);
  });

  it('계속 중단이면 30분마다 다시 알린다(그 사이에는 알리지 않음)', async () => {
    healthy = false;
    await tick(3);
    expect(slack).toHaveLength(1);
    await tick(20);
    expect(slack).toHaveLength(1);
    await tick(15);
    expect(slack).toHaveLength(2);
    expect(slack[1]).toContain('분째');
  });

  it('복구되면 outage.json에 endedAt을 기록하고 다시 중단되면 새 기록을 만든다', async () => {
    healthy = false;
    await tick(3);
    healthy = true;
    expect(await tick()).toBe('recovered');
    const ended = lib.readJson(outageFile());
    expect(ended.endedAt).toBe(1_700_000_000_000 + 3 * MIN);
    healthy = false;
    await tick(3);
    expect(lib.readJson(outageFile()).endedAt).toBeNull();
    expect(lib.readJson(outageFile()).startedAt).toBeGreaterThan(ended.startedAt);
    expect(slack).toHaveLength(2);
  });

  it('`systemctl stop`으로 멈춘 상태(inactive)는 제외한다', async () => {
    healthy = false;
    unit = 'inactive';
    expect(await tick(5)).toBe('skip_stopped');
    expect(slack).toEqual([]);
    unit = 'failed';
    await tick(3);
    expect(slack).toHaveLength(1);
  });

  it('업데이트 중(request.json 있고 status가 끝나지 않음)은 제외한다', async () => {
    healthy = false;
    fs.writeFileSync(path.join(cfg.updateDir, 'request.json'), '{}');
    expect(await tick(5)).toBe('skip_updating');
    lib.writeJsonAtomic(path.join(cfg.updateDir, 'status.json'), { phase: 'running' });
    expect(await tick(5)).toBe('skip_updating');
    lib.writeJsonAtomic(path.join(cfg.updateDir, 'status.json'), { phase: 'finished' });
    await tick(3);
    expect(slack).toHaveLength(1);
  });

  it('fatal 로그가 늦게 생기면 outage.json의 lastFatal을 채운다', async () => {
    healthy = false;
    await tick(3);
    expect(lib.readJson(outageFile()).lastFatal).toBeNull();
    writeFatal('늦게 기록된 오류');
    await tick();
    expect(lib.readJson(outageFile()).lastFatal).toBe('늦게 기록된 오류');
  });

  it('숫자 level(60)도 fatal로 읽고, 로그 폴더가 없으면 null', () => {
    expect(monitor.lastFatalLine(cfg)).toBeNull();
    const dir = path.join(cfg.dataRoot, 'logs', 'server');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'a.jsonl'), `${JSON.stringify({ level: 60, msg: '죽음' })}\n`);
    expect(monitor.lastFatalLine(cfg)).toBe('죽음');
    fs.writeFileSync(path.join(dir, 'a.jsonl'), 'fatal but not json\n');
    expect(monitor.lastFatalLine(cfg)).toBeNull();
  });

  it('current가 없으면 실행 버전은 알 수 없음으로 표시한다', async () => {
    fs.rmSync(cfg.currentLink);
    healthy = false;
    await tick(3);
    expect(slack[0]).toContain('알 수 없음');
    expect(slack[0]).toContain('기록 없음');
  });

  it('기본 의존성: 가짜 systemctl 출력의 첫 줄을 상태로 쓴다', async () => {
    const bin = path.join(getTestRoot().root, `fakebin-${seq}`);
    fs.mkdirSync(bin);
    const script = path.join(bin, 'systemctl');
    fs.writeFileSync(script, '#!/bin/sh\necho inactive\necho extra\n', { mode: 0o755 });
    const d = monitor.createDeps({ ...cfg, systemctl: script });
    expect(await d.unitState()).toBe('inactive');
    fs.writeFileSync(script, '#!/bin/sh\nexit 3\n', { mode: 0o755 });
    expect(await d.unitState()).toBe('unknown');
    expect(typeof d.now()).toBe('number');
  });
});

describe('lib: 설정·마스킹·Slack 전송', () => {
  it('server.env를 읽고 환경 변수가 우선한다', () => {
    const root = path.join(getTestRoot().root, 'libenv', String(++seq));
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(
      path.join(root, 'server.env'),
      '# 주석\nPORT=9000\nDATA_ROOT=/d\nSLACK_WEBHOOK_URL=http://127.0.0.1:1/x\n\n잘못된줄\nSESSION_SECRET=sss-secret-value\n',
    );
    const c = lib.loadConfig({ HOME: root, DEVSERVER_CONFIG_DIR: root });
    expect(c.port).toBe(9000);
    expect(c.dataRoot).toBe('/d');
    expect(c.healthUrl).toBe('http://127.0.0.1:9000/healthz');
    expect(c.slack.webhookUrl).toBe('http://127.0.0.1:1/x');
    expect(c.secrets).toContain('sss-secret-value');
    const c2 = lib.loadConfig({
      HOME: root,
      DEVSERVER_CONFIG_DIR: root,
      PORT: '1234',
      UPDATER_SANDBOX: 'none',
    });
    expect(c2.port).toBe(1234);
    expect(c2.sandbox).toBe('none');
    expect(lib.loadConfig({ HOME: root, DEVSERVER_CONFIG_DIR: path.join(root, 'nope') }).port).toBe(
      8720,
    );
  });

  it('mask: 토큰·Bearer·알려진 비밀값을 가린다', () => {
    const t = lib.mask('xoxb-123-abc Bearer abc.def token=zzz1234 hello SECRETVALUE', [
      'SECRETVALUE',
      'x',
    ]);
    expect(t).not.toMatch(/xoxb|abc\.def|zzz1234|SECRETVALUE/);
    expect(t).toContain('hello');
  });

  it('Slack 웹훅 전송: 성공·실패·미설정', async () => {
    let body = '';
    let status = 200;
    const srv = http.createServer((req, res) => {
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        res.statusCode = status;
        res.end('ok');
      });
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const port = (srv.address() as any).port;
    try {
      const c = {
        slack: { botToken: null, channel: null, webhookUrl: `http://127.0.0.1:${port}/hook` },
        secrets: ['topsecret'],
      };
      expect(await lib.sendSlack(c, '알림 topsecret')).toBe(true);
      expect(JSON.parse(body).text).toBe('알림 ***');
      status = 500;
      expect(await lib.sendSlack(c, 'x')).toBe(false);
      expect(await lib.sendSlack({ slack: {}, secrets: [] }, 'x')).toBe(false);
      expect(
        await lib.sendSlack({ slack: { webhookUrl: 'http://127.0.0.1:1/x' }, secrets: [] }, 'x'),
      ).toBe(false);
    } finally {
      await new Promise((r) => srv.close(r));
    }
  });

  it('checkHealth: 200만 true, 연결 실패·잘못된 주소는 false', async () => {
    let code = 200;
    const srv = http.createServer((_q, res) => {
      res.statusCode = code;
      res.end('{}');
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${(srv.address() as any).port}/healthz`;
    try {
      expect(await lib.checkHealth(url)).toBe(true);
      code = 503;
      expect(await lib.checkHealth(url)).toBe(false);
    } finally {
      await new Promise((r) => srv.close(r));
    }
    expect(await lib.checkHealth(url)).toBe(false);
    expect(await lib.checkHealth('not a url')).toBe(false);
  });

  it('run: 종료 코드·출력·시간 초과·없는 명령', async () => {
    expect((await lib.run('sh', ['-c', 'echo hi; exit 3'])).code).toBe(3);
    expect((await lib.run('sh', ['-c', 'echo hi'])).out).toContain('hi');
    const t = await lib.run('sleep', ['5'], { timeoutMs: 100 });
    expect(t).toMatchObject({ code: 124, timedOut: true });
    expect((await lib.run('/없는/명령', [])).code).toBe(127);
  });
});
