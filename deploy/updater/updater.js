'use strict';
// 21 8절·15 5.12절: devserver-updater. `<dataRoot>/update/request.json`을 받아 태그를 빌드·시험 기동한 뒤
// `current` 링크를 바꾸고, 상태 점검·10분 관찰에 실패하면 이전 release로 되돌린다.
// 서버는 자신을 교체하지 않는다. 이 파일은 의존성 없는 JavaScript이며 `/usr/bin/node`로 실행된다.

const fs = require('node:fs');
const path = require('node:path');
const lib = require('./lib.js');

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;

/** 8.2절 단계 번호와 제한 시간 */
const STEP = {
  TAG: 1,
  BUILD: 2,
  SMOKE: 3,
  WAIT: 4,
  BACKUP: 5,
  SWITCH: 6,
  CHECK: 7,
  RESUME: 8,
  OBSERVE: 9,
  DONE: 10,
};
const LIMITS = {
  tag: 2 * MINUTE,
  build: 15 * MINUTE,
  smoke: 2 * MINUTE,
  idle: 30 * MINUTE,
  idleGrace: MINUTE,
  retryDelay: HOUR,
  maxWaitRetries: 3,
  backup: 10 * MINUTE,
  restart: MINUTE,
  health: 120 * SECOND,
  healthEvery: 5 * SECOND,
  healthOk: 3,
  check: MINUTE,
  observe: 10 * MINUTE,
  keepReleases: 3,
};

const TAG_RE = /^devserver-v\d+\.\d+\.\d+$/;
const SHA_RE = /^[0-9a-f]{7,64}$/;

function validateRequest(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const ok =
    raw.version === 1 &&
    typeof raw.requestId === 'string' &&
    raw.requestId.length > 0 &&
    raw.requestId.length <= 64 &&
    typeof raw.from === 'string' &&
    SHA_RE.test(raw.from) &&
    typeof raw.to === 'string' &&
    SHA_RE.test(raw.to) &&
    typeof raw.tag === 'string' &&
    TAG_RE.test(raw.tag) &&
    (raw.mode === 'auto' || raw.mode === 'approved') &&
    typeof raw.hasMigration === 'boolean';
  return ok ? raw : null;
}

/** 샌드박스(11 5.2절 `P-CMD`): 쓰기는 새 release 폴더와 캐시만, 비밀 폴더는 가린다. 시험은 `none`. */
function bwrapArgs({ releaseDir, cacheDir, home, hidden = [], net = true }) {
  const args = ['--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp'];
  args.push('--bind', releaseDir, releaseDir, '--bind', cacheDir, cacheDir);
  for (const h of hidden) if (fs.existsSync(h)) args.push('--tmpfs', h);
  args.push(
    '--unshare-pid',
    '--unshare-ipc',
    '--unshare-uts',
    '--die-with-parent',
    '--new-session',
  );
  if (!net) args.push('--unshare-net');
  args.push('--setenv', 'HOME', path.join(cacheDir, 'home'), '--chdir', releaseDir);
  void home;
  return args;
}

function latestBackupDir(backupRoot) {
  const base = path.join(backupRoot, 'db');
  let names;
  try {
    names = fs
      .readdirSync(base, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort();
  } catch {
    return null;
  }
  const last = names.at(-1);
  return last ? path.join(base, last) : null;
}

/** 실제 환경과 닿는 부분을 한 곳에 모은다. 시험은 이 중 필요한 것만 바꿔 끼운다. */
function createDeps(cfg) {
  const sandboxEnv = (extra = {}) => ({
    PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
    HOME: path.join(cfg.cacheDir, 'home'),
    npm_config_cache: path.join(cfg.cacheDir, 'npm'),
    CI: '1',
    ...extra,
  });
  const hidden = [
    cfg.configDir,
    path.join(cfg.home, '.ssh'),
    path.join(cfg.home, '.claude'),
    path.join(cfg.dataRoot, 'db'),
  ];
  const wrap = (releaseDir, cmd, args, { net }) =>
    cfg.sandbox === 'none'
      ? { cmd, args }
      : {
          cmd: 'bwrap',
          args: [
            ...bwrapArgs({ releaseDir, cacheDir: cfg.cacheDir, home: cfg.home, hidden, net }),
            cmd,
            ...args,
          ],
        };
  return {
    now: () => Date.now(),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    log: (line) => process.stdout.write(`${new Date().toISOString()} ${line}\n`),
    git: (args, timeoutMs = LIMITS.tag) =>
      lib.run('git', ['-C', cfg.repoPath, ...args], { timeoutMs }),
    cloneAndBuild: async (tag, releaseDir) => {
      fs.mkdirSync(cfg.releasesDir, { recursive: true });
      fs.mkdirSync(path.join(cfg.cacheDir, 'home'), { recursive: true });
      fs.mkdirSync(path.join(cfg.cacheDir, 'npm'), { recursive: true });
      const c = await lib.run(
        'git',
        ['clone', '--quiet', '--branch', tag, '--no-hardlinks', cfg.repoPath, releaseDir],
        { timeoutMs: 5 * MINUTE },
      );
      if (c.code !== 0) return { ok: false, out: `clone 실패: ${c.out}` };
      const head = await lib.run('git', ['-C', releaseDir, 'rev-parse', 'HEAD']);
      const w = wrap(releaseDir, 'sh', ['-c', cfg.buildCommand], { net: true });
      const b = await lib.run(w.cmd, w.args, {
        cwd: releaseDir,
        env: sandboxEnv(),
        timeoutMs: LIMITS.build,
      });
      return {
        ok: b.code === 0,
        out: b.code === 0 ? head.out.trim() : `빌드 실패: ${b.out}`,
        head: head.out.trim(),
      };
    },
    smoke: async (releaseDir) => {
      const tmp = fs.mkdtempSync(path.join(cfg.tmpDir, 'devserver-smoke-'));
      try {
        const root = path.join(tmp, 'data');
        fs.mkdirSync(path.join(root, 'db'), { recursive: true, mode: 0o700 });
        const b = latestBackupDir(cfg.backupRoot);
        if (b && fs.existsSync(path.join(b, 'devserver.sqlite'))) {
          fs.copyFileSync(
            path.join(b, 'devserver.sqlite'),
            path.join(root, 'db', 'devserver.sqlite'),
          );
        }
        const w = wrap(releaseDir, cfg.node, ['apps/server/dist/main.js', '--smoke'], {
          net: false,
        });
        const r = await lib.run(w.cmd, w.args, {
          cwd: releaseDir,
          env: sandboxEnv({ DEVSERVER_SMOKE_ROOT: root, NODE_ENV: 'production' }),
          timeoutMs: LIMITS.smoke,
        });
        return { ok: r.code === 0 && r.out.includes('SMOKE_OK'), out: r.out };
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    },
    systemctl: (args, timeoutMs = LIMITS.restart) => lib.run(cfg.systemctl, args, { timeoutMs }),
    health: () => lib.checkHealth(cfg.healthUrl),
    /** 실행 중인 서버의 release 폴더(`MainPID`의 cwd) */
    runningRelease: async () => {
      const r = await lib.run(cfg.systemctl, ['show', '-p', 'MainPID', '--value', cfg.unit]);
      const pid = Number(r.out.trim());
      if (!Number.isInteger(pid) || pid <= 0) return null;
      return lib.realpathOrNull(`/proc/${pid}/cwd`);
    },
    restartCount: async () => {
      const r = await lib.run(cfg.systemctl, ['show', '-p', 'NRestarts', '--value', cfg.unit]);
      const n = Number(r.out.trim());
      return Number.isInteger(n) ? n : null;
    },
    devserver: (args, timeoutMs, releaseDir) =>
      lib.run(
        releaseDir ? cfg.node : 'devserver',
        releaseDir ? [path.join(releaseDir, 'apps/server/bin/devserver'), ...args] : args,
        {
          timeoutMs,
        },
      ),
    slack: (text) => lib.sendSlack(cfg, text),
  };
}

function statusFile(cfg) {
  return path.join(cfg.updateDir, 'status.json');
}

/**
 * 한 번의 요청을 끝까지 처리한다. 반환: `{ outcome }`
 * `no_request` | `already_finished` | `applied` | `failed` | `rolled_back` | `returned`
 */
async function runUpdate(cfg, deps) {
  const reqFile = path.join(cfg.updateDir, 'request.json');
  const req = validateRequest(lib.readJson(reqFile));
  if (!req) return { outcome: 'no_request' };
  const releaseDir = path.join(cfg.releasesDir, req.tag);
  const log = (m) => deps.log(`[${req.requestId}] ${m}`);

  let st = lib.readJson(statusFile(cfg));
  const resuming = st && st.requestId === req.requestId;
  const save = (patch = {}) => {
    st = { ...st, ...patch, updatedAt: deps.now() };
    lib.writeJsonAtomic(statusFile(cfg), st);
  };
  const finish = (result, summary) => {
    save({ phase: 'finished', result, failureSummary: summary ?? null });
    fs.rmSync(reqFile, { force: true });
    log(`종료: ${result}${summary ? ` — ${summary}` : ''}`);
    return { outcome: result };
  };

  if (resuming && st.phase === 'finished') {
    fs.rmSync(reqFile, { force: true });
    return { outcome: 'already_finished' };
  }

  if (!resuming) {
    const cur = lib.realpathOrNull(cfg.currentLink);
    st = {
      version: 1,
      requestId: req.requestId,
      step: STEP.TAG,
      phase: 'running',
      result: null,
      failureSummary: null,
      previousReleasePath: null,
      backupPath: null,
      hasMigration: req.hasMigration,
      waitRetryCount: 0,
      dispatchWasPaused: false,
      fromVersion: cur ? path.basename(cur) : null,
      toVersion: req.tag,
      switchedAt: null,
      updatedAt: deps.now(),
    };
    save();
  }

  // 8.3절 마지막 항목: 전환 전이면 중단 처리, 전환 후면 7단계부터 다시 한다.
  let startAtCheck = false;
  if (resuming) {
    const linked = lib.realpathOrNull(cfg.currentLink) === lib.realpathOrNull(releaseDir);
    const switched =
      st.step > STEP.SWITCH || (st.step === STEP.SWITCH && (st.switchedAt !== null || linked));
    if (!switched) {
      log('updater가 전환 전에 중단되었습니다. 요청을 취소합니다.');
      return finish('returned', 'updater가 전환 전에 다시 시작되어 요청을 취소했습니다.');
    }
    if (st.switchedAt === null) save({ switchedAt: deps.now() });
    startAtCheck = true;
    log('전환 후 재시작: 7단계부터 다시 합니다.');
  }

  const note = (step) => {
    save({ step });
    log(`단계 ${step}`);
  };

  const verifyRunning = async (release, label) => {
    save(); // 점검 중에도 갱신 시각을 새로 쓴다
    const started = deps.now();
    let okRun = 0;
    while (deps.now() - started < LIMITS.health && okRun < LIMITS.healthOk) {
      okRun = (await deps.health()) ? okRun + 1 : 0;
      if (okRun < LIMITS.healthOk) await deps.sleep(LIMITS.healthEvery);
    }
    if (okRun < LIMITS.healthOk)
      return { ok: false, reason: '상태 점검 실패(120초 안에 /healthz 응답 없음)' };
    const running = await deps.runningRelease();
    if (running === null || running !== lib.realpathOrNull(release)) {
      return { ok: false, reason: `상태 점검 실패(실행 중인 버전이 ${label}이(가) 아님)` };
    }
    const c = await deps.devserver(['check', '--local'], LIMITS.check, release);
    if (c.code !== 0)
      return { ok: false, reason: '상태 점검 실패(devserver check --local 불통과)' };
    return { ok: true };
  };

  const rollback = async (reason) => {
    log(`롤백 시작: ${reason}`);
    const prev = st.previousReleasePath;
    save({ failureSummary: reason });
    if (!prev || !fs.existsSync(prev)) {
      const msg = `롤백 불가: 이전 release를 찾을 수 없음(${reason})`;
      await deps.slack(
        `⚠ devserver 업데이트 롤백 실패 — ${msg}. 15 8.2절의 수동 롤백이 필요합니다.`,
      );
      return finish('failed', msg);
    }
    try {
      lib.switchLink(cfg.currentLink, prev);
      if (st.hasMigration && st.backupPath) {
        await deps.systemctl(['stop', cfg.unit]);
        const r = await deps.devserver(['admin', 'restore', st.backupPath], LIMITS.backup);
        if (r.code !== 0) throw new Error(`DB 복원 실패: ${r.out.trim().slice(-200)}`);
        const s = await deps.systemctl(['start', cfg.unit]);
        if (s.code !== 0) throw new Error('이전 버전 시작 실패');
      } else {
        const s = await deps.systemctl(['restart', cfg.unit]);
        if (s.code !== 0) throw new Error('이전 버전 재시작 실패');
      }
      const v = await verifyRunning(prev, path.basename(prev));
      if (!v.ok) throw new Error(v.reason);
    } catch (e) {
      const msg = `롤백 점검 실패: ${e.message}(원인: ${reason})`;
      await deps.slack(
        `⚠ devserver 업데이트 롤백 실패 — ${msg}. 15 8.2절의 수동 롤백이 필요합니다.`,
      );
      return finish('failed', msg);
    }
    return finish('rolled_back', reason);
  };

  const observe = async () => {
    note(STEP.OBSERVE);
    const base = await deps.restartCount();
    const started = deps.now();
    let failStreak = 0;
    while (deps.now() - started < LIMITS.observe) {
      await deps.sleep(LIMITS.healthEvery);
      failStreak = (await deps.health()) ? 0 : failStreak + 1;
      if (failStreak >= 3) return '관찰 중 /healthz 연속 3회 실패';
      const rc = await deps.restartCount();
      if (base !== null && rc !== null && rc > base) return '관찰 중 비정상 재시작';
      const obs = lib.readJson(path.join(cfg.updateDir, 'observe.json'));
      if (obs && obs.requestId === req.requestId && Array.isArray(obs.events)) {
        const hit = obs.events.find(
          (e) => e && (e.kind === 'fingerprint_recurred' || e.kind === 'urgent_incident'),
        );
        if (hit) {
          return hit.kind === 'urgent_incident'
            ? '관찰 중 새 "긴급" 장애 발생'
            : '관찰 중 같은 지문의 오류 재발';
        }
      }
    }
    return null;
  };

  const afterSwitch = async () => {
    note(STEP.CHECK);
    const v = await verifyRunning(releaseDir, req.tag);
    if (!v.ok) return rollback(v.reason);
    note(STEP.RESUME);
    const bad = await observe();
    if (bad) return rollback(bad);
    note(STEP.DONE);
    prune(cfg, [lib.realpathOrNull(cfg.currentLink), st.previousReleasePath]);
    return finish('applied', null);
  };

  try {
    if (startAtCheck) return await afterSwitch();

    // 1. 태그 확인(태그 생성·push는 서버가 했다)
    note(STEP.TAG);
    const tagged = await deps.git([
      'rev-parse',
      '--verify',
      '--quiet',
      `refs/tags/${req.tag}^{commit}`,
    ]);
    const sha = tagged.out.trim();
    if (tagged.code !== 0 || !(sha.startsWith(req.to) || req.to.startsWith(sha))) {
      return finish('failed', `태그 ${req.tag}가 반영 대상 commit을 가리키지 않습니다.`);
    }

    // 2. clone·빌드
    note(STEP.BUILD);
    const existing = lib.realpathOrNull(releaseDir);
    if (existing && existing === lib.realpathOrNull(cfg.currentLink)) {
      return finish('failed', `${req.tag} release가 이미 실행 중입니다.`);
    }
    fs.rmSync(releaseDir, { recursive: true, force: true });
    const built = await deps.cloneAndBuild(req.tag, releaseDir);
    if (!built.ok) {
      fs.rmSync(releaseDir, { recursive: true, force: true });
      return finish('failed', String(built.out).trim().slice(-300));
    }

    // 3. 시험 기동
    note(STEP.SMOKE);
    const sm = await deps.smoke(releaseDir);
    if (!sm.ok) return finish('failed', `시험 기동 실패: ${String(sm.out).trim().slice(-300)}`);

    // 4. 배정 일시정지 후 실행 중 작업이 0개가 될 때까지 대기(서버가 일시정지·idle.json을 맡는다)
    for (;;) {
      note(STEP.WAIT);
      fs.rmSync(path.join(cfg.updateDir, 'idle.json'), { force: true });
      const idle = await waitIdle(cfg, deps, req.requestId);
      if (idle) break;
      const count = st.waitRetryCount + 1;
      save({ waitRetryCount: count });
      if (count > LIMITS.maxWaitRetries) {
        return finish(
          'returned',
          '실행 중인 작업이 끝나지 않아 반영을 보류합니다(승인 대기로 돌아감).',
        );
      }
      note(STEP.SMOKE); // 서버가 배정을 돌려 주도록 4단계 밖으로 나온다
      await deps.sleep(LIMITS.retryDelay);
    }

    // 5. 백업과 이전 release 기록
    note(STEP.BACKUP);
    const prev = lib.realpathOrNull(cfg.currentLink);
    if (!prev) return finish('failed', '`current` 링크가 없어 이전 release를 기록할 수 없습니다.');
    const bk = await deps.devserver(['admin', 'backup'], LIMITS.backup);
    if (bk.code !== 0) return finish('failed', `백업 실패: ${bk.out.trim().slice(-200)}`);
    save({ previousReleasePath: prev, backupPath: latestBackupDir(cfg.backupRoot) });

    // 6. 전환·재시작
    note(STEP.SWITCH);
    lib.switchLink(cfg.currentLink, releaseDir);
    save({ switchedAt: deps.now() });
    const rs = await deps.systemctl(['restart', cfg.unit]);
    if (rs.code !== 0) return await rollback('새 버전 재시작 실패');

    return await afterSwitch();
  } catch (e) {
    const msg = `updater 내부 오류: ${e && e.message ? e.message : e}`;
    log(msg);
    return st.switchedAt === null ? finish('failed', msg) : await rollback(msg);
  }
}

async function waitIdle(cfg, deps, requestId) {
  const started = deps.now();
  const limit = LIMITS.idle + LIMITS.idleGrace;
  while (deps.now() - started < limit) {
    const idle = lib.readJson(path.join(cfg.updateDir, 'idle.json'));
    if (idle && idle.requestId === requestId) return idle.idle === true;
    await deps.sleep(LIMITS.healthEvery);
  }
  return false;
}

/** release는 최근 3개만 남긴다(실행 중·이전 release는 항상 남김). */
function prune(cfg, keepPaths) {
  let names;
  try {
    names = fs.readdirSync(cfg.releasesDir, { withFileTypes: true }).filter((e) => e.isDirectory());
  } catch {
    return;
  }
  const keep = new Set(keepPaths.filter(Boolean));
  const dirs = names
    .map((e) => path.join(cfg.releasesDir, e.name))
    .map((p) => ({ p, real: lib.realpathOrNull(p), t: fs.statSync(p).mtimeMs }))
    .sort((a, b) => b.t - a.t);
  dirs.slice(0, LIMITS.keepReleases).forEach((d) => keep.add(d.real));
  for (const d of dirs) if (!keep.has(d.real)) fs.rmSync(d.p, { recursive: true, force: true });
}

async function main() {
  const cfg = lib.loadConfig();
  const r = await runUpdate(cfg, createDeps(cfg));
  process.stdout.write(`updater 종료: ${r.outcome}\n`);
  return 0; // 처리한 결과는 status.json에 있다. 비정상 종료는 예기치 못한 오류만 뜻한다.
}

module.exports = {
  runUpdate,
  createDeps,
  bwrapArgs,
  validateRequest,
  latestBackupDir,
  prune,
  LIMITS,
  STEP,
};

if (require.main === module) {
  main().then(
    (code) => process.exit(code),
    (e) => {
      process.stderr.write(`updater 오류: ${e && e.stack ? e.stack : e}\n`);
      process.exit(1);
    },
  );
}
