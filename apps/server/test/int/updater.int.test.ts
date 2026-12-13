/* eslint-disable @typescript-eslint/no-explicit-any -- CommonJS 모듈을 느슨하게 다룬다 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { getTestRoot } from '../harness/test-root.js';

// Step 52: TS-APL. devserver-updater(deploy/updater/updater.js)를 가짜 systemctl·임시 저장소·가짜 새 버전으로만 시험한다(NB-8).
// 실제 설치·실제 서버 재시작은 하지 않는다. 가짜 서버는 `current`가 가리키는 release의 표식 파일로 상태를 흉내 낸다.

const require = createRequire(import.meta.url);
const updater = require('../../../../deploy/updater/updater.js') as any;
const lib = require('../../../../deploy/updater/lib.js') as any;

const MIN = 60_000;
const GIT_ID = ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid'];
const FAKE_SYSTEMCTL = path.resolve(import.meta.dirname, '../fakes/bin/systemctl');

const BUILD_JS = `
const fs = require('fs');
const flags = fs.readFileSync('FLAGS', 'utf8').split(/\\s+/);
if (flags.includes('build_fail')) { console.error('tsc: error TS2304'); process.exit(1); }
fs.mkdirSync('apps/server/dist', { recursive: true });
const smoke = flags.includes('smoke_fail') ? "console.log('SMOKE_FAIL boom'); process.exit(1);" : "console.log('SMOKE_OK');";
fs.writeFileSync('apps/server/dist/main.js', smoke);
for (const f of ['BROKEN', 'CHECK_FAIL', 'LATE_FAIL', 'CRASH_LOOP', 'MIGRATION']) {
  if (flags.includes(f)) fs.writeFileSync(f, '1');
}
`;

interface World {
  root: string;
  cfg: any;
  repo: string;
  updateDir: string;
  calls: string[][];
  devserverCalls: string[][];
  slack: string[];
  now: number;
  running: string | null;
  restarts: number;
  restartedAt: number;
  idleMode: 'idle' | 'busy';
  observe: unknown;
  backupFails: boolean;
  throwOnBackup: boolean;
  deps: any;
}

let seq = 0;
let w: World;

function git(cwd: string, ...a: string[]): string {
  return execFileSync('git', [...GIT_ID, ...a], { cwd, encoding: 'utf8' }).trim();
}

function mkTag(tag: string, flags: string[] = []): string {
  fs.writeFileSync(path.join(w.repo, 'FLAGS'), `${flags.join('\n')}\n`);
  git(w.repo, 'add', '-A');
  git(w.repo, 'commit', '-q', '--allow-empty', '-m', `release ${tag}`);
  git(w.repo, 'tag', tag);
  return git(w.repo, 'rev-parse', 'HEAD');
}

function writeRequest(over: Record<string, unknown> = {}): any {
  const to = (over.to as string | undefined) ?? git(w.repo, 'rev-parse', 'HEAD');
  const req = {
    version: 1,
    requestId: `req-${seq}`,
    from: 'a'.repeat(40),
    to,
    tag: 'devserver-v1.0.1',
    mode: 'auto',
    approver: null,
    ticketId: null,
    hasMigration: false,
    requestedAt: w.now,
    ...over,
  };
  fs.mkdirSync(w.updateDir, { recursive: true });
  fs.writeFileSync(path.join(w.updateDir, 'request.json'), JSON.stringify(req));
  return req;
}

function status(): any {
  return lib.readJson(path.join(w.updateDir, 'status.json'));
}
function real(p: string): string {
  return fs.realpathSync(p);
}
const exists = (p: string): boolean => fs.existsSync(p);

function makeWorld(): World {
  seq += 1;
  const root = path.join(getTestRoot().root, 'updater', String(seq));
  const appRoot = path.join(root, 'apps', 'devserver');
  const dataRoot = path.join(root, 'data');
  const repo = path.join(root, 'repo');
  fs.mkdirSync(path.join(appRoot, 'releases', 'devserver-v1.0.0'), { recursive: true });
  fs.symlinkSync(path.join(appRoot, 'releases', 'devserver-v1.0.0'), path.join(appRoot, 'current'));
  fs.mkdirSync(path.join(dataRoot, 'update'), { recursive: true });
  fs.mkdirSync(repo, { recursive: true });
  git(repo, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(repo, 'build.js'), BUILD_JS);
  const cfg = lib.loadConfig({
    HOME: root,
    DEVSERVER_CONFIG_DIR: path.join(root, 'cfg'),
    DATA_ROOT: dataRoot,
    DEVSERVER_APP_ROOT: appRoot,
    SYSTEM_REPO_PATH: repo,
    UPDATER_SANDBOX: 'none',
    UPDATER_BUILD_COMMAND: 'node build.js',
    UPDATER_SYSTEMCTL: FAKE_SYSTEMCTL,
    UPDATER_TMPDIR: path.join(root, 'tmp'),
  });
  fs.mkdirSync(path.join(root, 'tmp'), { recursive: true });
  const world: World = {
    root,
    cfg,
    repo,
    updateDir: cfg.updateDir,
    calls: [],
    devserverCalls: [],
    slack: [],
    now: 1_000_000_000,
    running: real(path.join(appRoot, 'current')),
    restarts: 0,
    restartedAt: 0,
    idleMode: 'idle',
    observe: null,
    backupFails: false,
    throwOnBackup: false,
    deps: null,
  };
  const base = updater.createDeps(cfg);
  world.deps = {
    ...base,
    now: () => world.now,
    log: () => undefined,
    sleep: async (ms: number) => {
      world.now += ms;
      const st = lib.readJson(path.join(cfg.updateDir, 'status.json'));
      // 가짜 서버: 4단계에 들어오면 일시정지 후 idle.json을 쓴다(8.2절 4단계).
      if (st && st.phase === 'running' && st.step === 4) {
        lib.writeJsonAtomic(path.join(cfg.updateDir, 'idle.json'), {
          version: 1,
          requestId: st.requestId,
          idle: world.idleMode === 'idle',
          at: world.now,
        });
      }
      if (world.observe && st && st.step === 9) {
        lib.writeJsonAtomic(path.join(cfg.updateDir, 'observe.json'), world.observe);
      }
      if (world.running && exists(path.join(world.running, 'CRASH_LOOP')) && st?.step === 9) {
        world.restarts += 1;
      }
    },
    systemctl: async (args: string[]) => {
      world.calls.push(args);
      // 가짜 systemctl 실행 파일도 함께 부른다(호출 기록 파일 형식 확인)
      await base.systemctl(args);
      if (args[0] === 'restart' || args[0] === 'start') {
        world.running = real(path.join(appRoot, 'current'));
        world.restartedAt = world.now;
      }
      if (args[0] === 'stop') world.running = null;
      return { code: 0, out: '' };
    },
    health: async () => {
      if (!world.running) return false;
      if (exists(path.join(world.running, 'BROKEN'))) return false;
      if (exists(path.join(world.running, 'LATE_FAIL')) && world.now - world.restartedAt > 3 * MIN)
        return false;
      return true;
    },
    runningRelease: async () => world.running,
    restartCount: async () => world.restarts,
    devserver: async (args: string[], _t: number, release?: string) => {
      world.devserverCalls.push(args);
      if (args[0] === 'check') {
        return { code: release && exists(path.join(release, 'CHECK_FAIL')) ? 1 : 0, out: '' };
      }
      if (args[1] === 'backup') {
        if (world.throwOnBackup) throw new Error('backup exploded');
        if (world.backupFails) return { code: 1, out: '디스크 부족' };
        const d = path.join(cfg.backupRoot, 'db', '20261212T000000Z');
        fs.mkdirSync(d, { recursive: true });
        fs.writeFileSync(path.join(d, 'devserver.sqlite'), 'db');
        return { code: 0, out: '백업 완료' };
      }
      return { code: 0, out: '' };
    },
    slack: async (t: string) => {
      world.slack.push(t);
      return true;
    },
  };
  return world;
}

beforeEach(() => {
  w = makeWorld();
});

describe('TS-APL: 정상 반영', () => {
  it('1~10단계를 거쳐 current를 새 release로 바꾸고 applied를 기록한다', async () => {
    mkTag('devserver-v1.0.1');
    writeRequest();
    const r = await updater.runUpdate(w.cfg, w.deps);
    expect(status().failureSummary).toBeNull();
    expect(r.outcome).toBe('applied');
    const st = status();
    expect(st).toMatchObject({
      phase: 'finished',
      result: 'applied',
      step: 10,
      fromVersion: 'devserver-v1.0.0',
      toVersion: 'devserver-v1.0.1',
    });
    expect(st.previousReleasePath).toBe(real(path.join(w.cfg.releasesDir, 'devserver-v1.0.0')));
    expect(st.backupPath).toContain('20261212T000000Z');
    expect(st.switchedAt).toBeGreaterThan(0);
    expect(real(w.cfg.currentLink)).toBe(real(path.join(w.cfg.releasesDir, 'devserver-v1.0.1')));
    expect(w.calls).toEqual([['restart', 'devserver']]);
    expect(exists(path.join(w.updateDir, 'request.json'))).toBe(false);
    expect(w.devserverCalls.map((a) => a.join(' '))).toEqual(['admin backup', 'check --local']);
    // 가짜 systemctl이 호출 기록 형식대로 실행되었는지는 별도 시험에서 확인한다.
  });

  it('관찰 10분 동안 5초 간격으로 확인한다(시험 시계 기준 600초 이상 경과)', async () => {
    mkTag('devserver-v1.0.1');
    writeRequest();
    const t0 = w.now;
    await updater.runUpdate(w.cfg, w.deps);
    expect(w.now - t0).toBeGreaterThanOrEqual(10 * MIN);
  });

  it('release는 최근 3개만 남기되 실행 중·이전 release는 지우지 않는다', async () => {
    for (const v of ['0.9.8', '0.9.9']) {
      const d = path.join(w.cfg.releasesDir, `devserver-v${v}`);
      fs.mkdirSync(d, { recursive: true });
      const old = new Date(2020, 0, 1);
      fs.utimesSync(d, old, old);
    }
    mkTag('devserver-v1.0.1');
    writeRequest();
    await updater.runUpdate(w.cfg, w.deps);
    const names = fs.readdirSync(w.cfg.releasesDir).sort();
    expect(names).toContain('devserver-v1.0.0');
    expect(names).toContain('devserver-v1.0.1');
    expect(names).toHaveLength(3);
  });
});

describe('TS-APL: 전환 전 실패(운영 영향 없음)', () => {
  const before = (): string => real(w.cfg.currentLink);

  it('요청이 없거나 형식이 틀리면 아무것도 하지 않는다', async () => {
    expect((await updater.runUpdate(w.cfg, w.deps)).outcome).toBe('no_request');
    writeRequest({ to: 'a'.repeat(40), tag: 'v9', mode: 'x' });
    expect((await updater.runUpdate(w.cfg, w.deps)).outcome).toBe('no_request');
  });

  it('태그가 M을 가리키지 않으면 failed', async () => {
    mkTag('devserver-v1.0.1');
    writeRequest({ to: 'b'.repeat(40) });
    const cur = before();
    expect((await updater.runUpdate(w.cfg, w.deps)).outcome).toBe('failed');
    expect(status().failureSummary).toContain('태그');
    expect(real(w.cfg.currentLink)).toBe(cur);
    expect(w.calls).toEqual([]);
  });

  it('빌드 실패: failed, 만든 release 폴더 삭제, 재시작 없음', async () => {
    mkTag('devserver-v1.0.1', ['build_fail']);
    writeRequest();
    const cur = before();
    expect((await updater.runUpdate(w.cfg, w.deps)).outcome).toBe('failed');
    expect(status().failureSummary).toContain('빌드 실패');
    expect(exists(path.join(w.cfg.releasesDir, 'devserver-v1.0.1'))).toBe(false);
    expect(real(w.cfg.currentLink)).toBe(cur);
    expect(w.calls).toEqual([]);
    expect(exists(path.join(w.updateDir, 'request.json'))).toBe(false);
  });

  it('이미 실행 중인 태그 요청은 failed', async () => {
    fs.renameSync(
      path.join(w.cfg.releasesDir, 'devserver-v1.0.0'),
      path.join(w.cfg.releasesDir, 'devserver-v1.0.1'),
    );
    fs.rmSync(w.cfg.currentLink);
    fs.symlinkSync(path.join(w.cfg.releasesDir, 'devserver-v1.0.1'), w.cfg.currentLink);
    mkTag('devserver-v1.0.1');
    writeRequest();
    expect((await updater.runUpdate(w.cfg, w.deps)).outcome).toBe('failed');
    expect(status().failureSummary).toContain('이미 실행 중');
  });

  it('시험 기동 실패: failed, current 불변', async () => {
    mkTag('devserver-v1.0.1', ['smoke_fail']);
    writeRequest();
    const cur = before();
    expect((await updater.runUpdate(w.cfg, w.deps)).outcome).toBe('failed');
    expect(status().failureSummary).toContain('시험 기동 실패');
    expect(real(w.cfg.currentLink)).toBe(cur);
    expect(w.devserverCalls).toEqual([]);
  });

  it('백업 실패: failed, 전환하지 않는다', async () => {
    mkTag('devserver-v1.0.1');
    writeRequest();
    w.backupFails = true;
    const cur = before();
    expect((await updater.runUpdate(w.cfg, w.deps)).outcome).toBe('failed');
    expect(status().failureSummary).toContain('백업 실패');
    expect(real(w.cfg.currentLink)).toBe(cur);
    expect(w.calls).toEqual([]);
  });

  it('전환 전 예기치 못한 예외도 failed로 끝난다', async () => {
    mkTag('devserver-v1.0.1');
    writeRequest();
    w.throwOnBackup = true;
    expect((await updater.runUpdate(w.cfg, w.deps)).outcome).toBe('failed');
    expect(status().failureSummary).toContain('내부 오류');
  });

  it('실행 중 작업이 끝나지 않으면 1시간 뒤 3회 재시도 후 returned(승인 대기)', async () => {
    mkTag('devserver-v1.0.1');
    writeRequest();
    w.idleMode = 'busy';
    const steps: number[] = [];
    const sleep = w.deps.sleep;
    w.deps.sleep = async (ms: number) => {
      steps.push(status()?.step);
      await sleep(ms);
    };
    const t0 = w.now;
    expect((await updater.runUpdate(w.cfg, w.deps)).outcome).toBe('returned');
    expect(status()).toMatchObject({ result: 'returned', waitRetryCount: 4 });
    expect(w.now - t0).toBeGreaterThanOrEqual(3 * 60 * MIN);
    // 재시도 대기 중에는 서버가 배정을 돌려 줄 수 있게 4단계 밖(3단계)에 머문다.
    expect(steps).toContain(3);
    expect(w.calls).toEqual([]);
  });

  it('두 번째 시도에서 작업이 비면 계속 진행한다', async () => {
    mkTag('devserver-v1.0.1');
    writeRequest();
    w.idleMode = 'busy';
    const sleep = w.deps.sleep;
    w.deps.sleep = async (ms: number) => {
      if (ms === 60 * MIN) w.idleMode = 'idle';
      await sleep(ms);
    };
    expect((await updater.runUpdate(w.cfg, w.deps)).outcome).toBe('applied');
    expect(status().waitRetryCount).toBe(1);
  });
});

describe('TS-APL: 전환 후 실패 → 자동 롤백', () => {
  const prevRelease = (): string => real(path.join(w.cfg.releasesDir, 'devserver-v1.0.0'));

  it('/healthz가 120초 안에 ok가 아니면 이전 release로 복귀(rolled_back)', async () => {
    mkTag('devserver-v1.0.1', ['BROKEN']);
    writeRequest();
    expect((await updater.runUpdate(w.cfg, w.deps)).outcome).toBe('rolled_back');
    expect(status()).toMatchObject({ result: 'rolled_back' });
    expect(status().failureSummary).toContain('120초');
    expect(real(w.cfg.currentLink)).toBe(prevRelease());
    expect(w.calls).toEqual([
      ['restart', 'devserver'],
      ['restart', 'devserver'],
    ]);
    expect(w.slack).toEqual([]);
  });

  it('devserver check --local 실패도 롤백한다', async () => {
    mkTag('devserver-v1.0.1', ['CHECK_FAIL']);
    writeRequest();
    expect((await updater.runUpdate(w.cfg, w.deps)).outcome).toBe('rolled_back');
    expect(status().failureSummary).toContain('check --local');
  });

  it('실행 중인 버전이 새 태그가 아니면 롤백한다', async () => {
    mkTag('devserver-v1.0.1');
    writeRequest();
    const sys = w.deps.systemctl;
    let n = 0;
    w.deps.systemctl = async (a: string[]) => {
      const r = await sys(a);
      if (a[0] === 'restart' && n++ === 0) w.running = prevRelease(); // 새 버전이 안 떴다
      return r;
    };
    expect((await updater.runUpdate(w.cfg, w.deps)).outcome).toBe('rolled_back');
    expect(status().failureSummary).toContain('버전');
  });

  it('새 버전 재시작이 실패하면 롤백한다', async () => {
    mkTag('devserver-v1.0.1');
    writeRequest();
    const sys = w.deps.systemctl;
    let n = 0;
    w.deps.systemctl = async (a: string[]) => {
      const r = await sys(a);
      return a[0] === 'restart' && n++ === 0 ? { code: 1, out: 'failed' } : r;
    };
    expect((await updater.runUpdate(w.cfg, w.deps)).outcome).toBe('rolled_back');
    expect(status().failureSummary).toContain('재시작 실패');
  });

  it('마이그레이션이 있었으면 서버를 멈추고 5단계 백업을 복원한다', async () => {
    mkTag('devserver-v1.0.1', ['BROKEN']);
    writeRequest({ hasMigration: true });
    expect((await updater.runUpdate(w.cfg, w.deps)).outcome).toBe('rolled_back');
    expect(w.calls).toEqual([
      ['restart', 'devserver'],
      ['stop', 'devserver'],
      ['start', 'devserver'],
    ]);
    const restore = w.devserverCalls.find((a) => a[1] === 'restore');
    expect(restore?.[2]).toBe(status().backupPath);
    expect(real(w.cfg.currentLink)).toBe(prevRelease());
  });

  it('마이그레이션 복원 명령이 실패하면 failed + Slack(롤백 점검 실패)', async () => {
    mkTag('devserver-v1.0.1', ['BROKEN']);
    writeRequest({ hasMigration: true });
    const dev = w.deps.devserver;
    w.deps.devserver = async (a: string[], t: number, r?: string) =>
      a[1] === 'restore' ? { code: 1, out: '복원 불가' } : dev(a, t, r);
    expect((await updater.runUpdate(w.cfg, w.deps)).outcome).toBe('failed');
    expect(status().failureSummary).toContain('롤백 점검 실패');
    expect(w.slack).toHaveLength(1);
    expect(w.slack[0]).toContain('15 8.2절');
  });

  it('롤백 점검까지 실패하면 failed로 두고 더 시도하지 않으며 Slack으로 직접 알린다', async () => {
    mkTag('devserver-v1.0.1', ['BROKEN']);
    writeRequest();
    fs.writeFileSync(path.join(prevRelease(), 'BROKEN'), '1');
    expect((await updater.runUpdate(w.cfg, w.deps)).outcome).toBe('failed');
    expect(status()).toMatchObject({ result: 'failed' });
    expect(status().failureSummary).toContain('롤백 점검 실패');
    expect(w.slack).toHaveLength(1);
    expect(w.calls.filter((c) => c[0] === 'restart')).toHaveLength(2);
    expect(exists(path.join(w.updateDir, 'request.json'))).toBe(false);
  });

  it('이전 release 폴더가 사라졌으면 롤백 불가로 failed + Slack', async () => {
    mkTag('devserver-v1.0.1', ['BROKEN']);
    writeRequest();
    const dev = w.deps.devserver;
    w.deps.devserver = async (a: string[], t: number, r?: string) => {
      if (a[1] === 'backup') fs.rmSync(prevRelease(), { recursive: true, force: true });
      return dev(a, t, r);
    };
    // prevRelease를 지우면 current가 끊기므로 realpath 대신 기록된 경로 존재 여부로 판단한다.
    const cur = w.cfg.currentLink;
    const target = fs.readlinkSync(cur);
    expect((await updater.runUpdate(w.cfg, w.deps)).outcome).toBe('failed');
    expect(status().failureSummary).toContain('롤백 불가');
    expect(w.slack).toHaveLength(1);
    void target;
  });

  it('관찰 중 같은 지문 재발은 롤백한다', async () => {
    mkTag('devserver-v1.0.1');
    const req = writeRequest();
    w.observe = {
      version: 1,
      requestId: req.requestId,
      events: [{ kind: 'fingerprint_recurred', fingerprint: 'abc', ticketKey: 'DEV-1', at: 1 }],
    };
    expect((await updater.runUpdate(w.cfg, w.deps)).outcome).toBe('rolled_back');
    expect(status().failureSummary).toContain('재발');
  });

  it('관찰 중 새 긴급 장애도 롤백한다(다른 요청의 observe.json은 무시)', async () => {
    mkTag('devserver-v1.0.1');
    const req = writeRequest();
    w.observe = {
      version: 1,
      requestId: 'other',
      events: [{ kind: 'urgent_incident', fingerprint: null, ticketKey: null, at: 1 }],
    };
    expect((await updater.runUpdate(w.cfg, w.deps)).outcome).toBe('applied');
    w = makeWorld();
    mkTag('devserver-v1.0.1');
    const req2 = writeRequest();
    w.observe = {
      version: 1,
      requestId: req2.requestId,
      events: [{ kind: 'urgent_incident', fingerprint: null, ticketKey: null, at: 1 }],
    };
    expect((await updater.runUpdate(w.cfg, w.deps)).outcome).toBe('rolled_back');
    expect(status().failureSummary).toContain('긴급');
    void req;
  });

  it('관찰 중 /healthz 연속 3회 실패, 비정상 재시작은 롤백한다', async () => {
    mkTag('devserver-v1.0.1', ['LATE_FAIL']);
    writeRequest();
    expect((await updater.runUpdate(w.cfg, w.deps)).outcome).toBe('rolled_back');
    expect(status().failureSummary).toContain('연속 3회');

    w = makeWorld();
    mkTag('devserver-v1.0.1', ['CRASH_LOOP']);
    writeRequest();
    expect((await updater.runUpdate(w.cfg, w.deps)).outcome).toBe('rolled_back');
    expect(status().failureSummary).toContain('비정상 재시작');
  });

  it('전환 후 예기치 못한 예외는 롤백으로 이어진다', async () => {
    mkTag('devserver-v1.0.1');
    writeRequest();
    const h = w.deps.health;
    let first = true;
    w.deps.health = async () => {
      if (first && w.running?.endsWith('devserver-v1.0.1')) {
        first = false;
        throw new Error('probe exploded');
      }
      return h();
    };
    expect((await updater.runUpdate(w.cfg, w.deps)).outcome).toBe('rolled_back');
    expect(status().failureSummary).toContain('내부 오류');
  });
});

describe('TS-APL: updater 중간 종료 후 재시작(8.3절 마지막 항목, RT-9 ④)', () => {
  function seedStatus(over: Record<string, unknown>, req: any): void {
    lib.writeJsonAtomic(path.join(w.updateDir, 'status.json'), {
      version: 1,
      requestId: req.requestId,
      step: 1,
      phase: 'running',
      result: null,
      failureSummary: null,
      previousReleasePath: real(path.join(w.cfg.releasesDir, 'devserver-v1.0.0')),
      backupPath: null,
      hasMigration: false,
      waitRetryCount: 0,
      dispatchWasPaused: false,
      fromVersion: 'devserver-v1.0.0',
      toVersion: req.tag,
      switchedAt: null,
      updatedAt: w.now,
      ...over,
    });
  }

  it('전환 전(예: 3단계)에 죽었다면 중단 처리(returned)하고 요청을 지운다', async () => {
    mkTag('devserver-v1.0.1');
    const req = writeRequest();
    seedStatus({ step: 3 }, req);
    expect((await updater.runUpdate(w.cfg, w.deps)).outcome).toBe('returned');
    expect(w.calls).toEqual([]);
    expect(exists(path.join(w.updateDir, 'request.json'))).toBe(false);
  });

  it('6단계에서 링크를 바꾸기 전에 죽었다면 중단 처리한다', async () => {
    mkTag('devserver-v1.0.1');
    const req = writeRequest();
    seedStatus({ step: 6 }, req);
    expect((await updater.runUpdate(w.cfg, w.deps)).outcome).toBe('returned');
    expect(real(w.cfg.currentLink)).toBe(real(path.join(w.cfg.releasesDir, 'devserver-v1.0.0')));
  });

  it('전환 직후(링크는 바뀌었고 switchedAt은 아직 없음) 죽었다면 7단계부터 이어 applied', async () => {
    mkTag('devserver-v1.0.1');
    const req = writeRequest();
    const rel = path.join(w.cfg.releasesDir, 'devserver-v1.0.1');
    fs.mkdirSync(path.join(rel, 'apps'), { recursive: true });
    lib.switchLink(w.cfg.currentLink, rel);
    w.running = real(rel);
    seedStatus({ step: 6 }, req);
    expect((await updater.runUpdate(w.cfg, w.deps)).outcome).toBe('applied');
    expect(status().switchedAt).toBeGreaterThan(0);
    expect(w.calls).toEqual([]); // 다시 재시작하지 않는다
  });

  it('전환 후(7단계) 죽은 뒤 점검이 실패하면 롤백한다', async () => {
    mkTag('devserver-v1.0.1');
    const req = writeRequest();
    const rel = path.join(w.cfg.releasesDir, 'devserver-v1.0.1');
    fs.mkdirSync(rel, { recursive: true });
    fs.writeFileSync(path.join(rel, 'BROKEN'), '1');
    lib.switchLink(w.cfg.currentLink, rel);
    w.running = real(rel);
    seedStatus({ step: 7, switchedAt: w.now }, req);
    expect((await updater.runUpdate(w.cfg, w.deps)).outcome).toBe('rolled_back');
  });

  it('이미 끝난 상태면 요청만 지우고 다시 하지 않는다', async () => {
    mkTag('devserver-v1.0.1');
    const req = writeRequest();
    seedStatus({ step: 10, phase: 'finished', result: 'applied' }, req);
    expect((await updater.runUpdate(w.cfg, w.deps)).outcome).toBe('already_finished');
    expect(exists(path.join(w.updateDir, 'request.json'))).toBe(false);
    expect(w.calls).toEqual([]);
  });
});

describe('updater 보조 함수', () => {
  it('bwrap 인자: 쓰기는 release·캐시만, 비밀 폴더는 가리고 네트워크는 선택', () => {
    const hidden = path.join(w.root, 'hidden');
    fs.mkdirSync(hidden);
    const a = updater.bwrapArgs({
      releaseDir: '/r',
      cacheDir: '/c',
      home: '/h',
      hidden: [hidden, '/없는/경로'],
      net: false,
    });
    expect(a.slice(0, 3)).toEqual(['--ro-bind', '/', '/']);
    expect(a.join(' ')).toContain('--bind /r /r --bind /c /c');
    expect(a).toContain('--unshare-net');
    expect(a.join(' ')).toContain(`--tmpfs ${hidden}`);
    expect(a.join(' ')).not.toContain('/없는/경로');
    expect(updater.bwrapArgs({ releaseDir: '/r', cacheDir: '/c', home: '/h' })).not.toContain(
      '--unshare-net',
    );
  });

  it('요청 검증: 태그·sha·mode 형식', () => {
    const ok = {
      version: 1,
      requestId: 'r',
      from: 'abcdef1',
      to: 'abcdef2',
      tag: 'devserver-v1.2.3',
      mode: 'approved',
      hasMigration: false,
    };
    expect(updater.validateRequest(ok)).toBe(ok);
    expect(updater.validateRequest({ ...ok, tag: 'v1.2.3' })).toBeNull();
    expect(updater.validateRequest({ ...ok, to: 'XYZ' })).toBeNull();
    expect(updater.validateRequest(null)).toBeNull();
    expect(updater.validateRequest({ ...ok, hasMigration: 'no' })).toBeNull();
  });

  it('latestBackupDir: 없으면 null, 있으면 가장 늦은 이름', () => {
    expect(updater.latestBackupDir(path.join(w.root, 'nobackup'))).toBeNull();
    fs.mkdirSync(path.join(w.cfg.backupRoot, 'db', '20260101T000000Z'), { recursive: true });
    fs.mkdirSync(path.join(w.cfg.backupRoot, 'db', '20261212T000000Z'), { recursive: true });
    expect(updater.latestBackupDir(w.cfg.backupRoot)).toContain('20261212T000000Z');
    fs.rmSync(path.join(w.cfg.backupRoot, 'db'), { recursive: true });
    fs.mkdirSync(path.join(w.cfg.backupRoot, 'db'));
    expect(updater.latestBackupDir(w.cfg.backupRoot)).toBeNull();
  });

  it('가짜 systemctl 실행 파일로 호출 기록을 남긴다(NB-8: 실제 systemctl 호출 없음)', async () => {
    const log = path.join(w.root, 'sysctl.log');
    const cfg = { ...w.cfg, systemctl: FAKE_SYSTEMCTL };
    process.env.SYSTEMCTL_FAKE_LOG = log;
    try {
      const d = updater.createDeps(cfg);
      expect((await d.systemctl(['restart', 'devserver'])).code).toBe(0);
    } finally {
      delete process.env.SYSTEMCTL_FAKE_LOG;
    }
    expect(JSON.parse(fs.readFileSync(log, 'utf8').trim()).args).toEqual(['restart', 'devserver']);
  });

  it('runningRelease·restartCount: systemctl show 출력을 해석한다', async () => {
    const bin = path.join(w.root, 'fakebin');
    fs.mkdirSync(bin);
    const script = path.join(bin, 'systemctl');
    fs.writeFileSync(
      script,
      `#!/bin/sh\ncase "$*" in\n*MainPID*) echo ${process.pid};;\n*NRestarts*) echo 4;;\nesac\n`,
      { mode: 0o755 },
    );
    const d = updater.createDeps({ ...w.cfg, systemctl: script });
    expect(await d.runningRelease()).toBe(real(process.cwd()));
    expect(await d.restartCount()).toBe(4);
    fs.writeFileSync(script, '#!/bin/sh\necho 0\n', { mode: 0o755 });
    expect(await d.runningRelease()).toBeNull();
    fs.writeFileSync(script, '#!/bin/sh\necho abc\n', { mode: 0o755 });
    expect(await d.restartCount()).toBeNull();
  });

  it('기본 devserver 실행기: release가 있으면 그 폴더의 bin을 node로 실행한다', async () => {
    const rel = path.join(w.root, 'rel');
    fs.mkdirSync(path.join(rel, 'apps/server/bin'), { recursive: true });
    fs.writeFileSync(
      path.join(rel, 'apps/server/bin/devserver'),
      'console.log(process.argv.slice(2).join(" "));',
    );
    const d = updater.createDeps({ ...w.cfg, node: process.execPath });
    const r = await d.devserver(['check', '--local'], 10_000, rel);
    expect(r).toMatchObject({ code: 0 });
    expect(r.out).toContain('check --local');
  });
});
