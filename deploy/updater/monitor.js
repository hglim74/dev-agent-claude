'use strict';
// 21 9절·15 5.12절: devserver-monitor. 1분마다 `/healthz`를 확인해 연속 3회 실패하면 Slack으로 알린다.
// 감시는 알리기만 한다(자동 롤백은 업데이트 프로세스의 점검·관찰 중에만). 의존성 없는 JavaScript.

const fs = require('node:fs');
const path = require('node:path');
const lib = require('./lib.js');

const MINUTE = 60_000;
const FAIL_LIMIT = 3;
const RENOTIFY_MS = 30 * MINUTE;
const STATE_FILE = 'monitor.json';
const OUTAGE_FILE = 'outage.json';

function createDeps(cfg) {
  return {
    now: () => Date.now(),
    health: () => lib.checkHealth(cfg.healthUrl),
    /** `systemctl is-active` 출력(`active`·`inactive`·`failed`·`activating` …) */
    unitState: async () => {
      const r = await lib.run(cfg.systemctl, ['is-active', cfg.unit], { timeoutMs: 10_000 });
      return r.out.trim().split('\n')[0] || 'unknown';
    },
    slack: (text) => lib.sendSlack(cfg, text),
    log: (l) => process.stdout.write(`${new Date().toISOString()} ${l}\n`),
  };
}

/** 가장 최근 서버 로그에서 마지막 `fatal` 한 줄을 뽑아 가린다. 없으면 null. */
function lastFatalLine(cfg) {
  const dir = path.join(cfg.dataRoot, 'logs', 'server');
  let files;
  try {
    files = fs
      .readdirSync(dir)
      .filter((n) => n.endsWith('.jsonl'))
      .sort()
      .reverse();
  } catch {
    return null;
  }
  for (const name of files.slice(0, 2)) {
    let text;
    try {
      text = fs.readFileSync(path.join(dir, name), 'utf8');
    } catch {
      continue;
    }
    const lines = text.split('\n').slice(-500).reverse();
    for (const line of lines) {
      if (!line.includes('fatal') && !line.includes('"level":60')) continue;
      try {
        const o = JSON.parse(line);
        if (o.level === 'fatal' || o.level === 60) {
          return lib.mask(String(o.message || o.msg || '(내용 없음)'), cfg.secrets).slice(0, 200);
        }
      } catch {
        /* 깨진 줄은 건너뛴다 */
      }
    }
  }
  return null;
}

function runningVersion(cfg) {
  const cur = lib.realpathOrNull(cfg.currentLink);
  return cur ? path.basename(cur) : null;
}

function updateInProgress(cfg) {
  if (!fs.existsSync(path.join(cfg.updateDir, 'request.json'))) return false;
  const st = lib.readJson(path.join(cfg.updateDir, 'status.json'));
  return !st || st.phase !== 'finished';
}

function message(cfg, outage, nowMs) {
  const since = new Date(outage.startedAt).toISOString();
  const mins = Math.max(0, Math.round((nowMs - outage.startedAt) / MINUTE));
  return [
    `🚨 devserver 서버가 응답하지 않습니다(${mins}분째).`,
    `중단 시각: ${since}`,
    `실행 버전: ${outage.runningVersion ?? '알 수 없음'}`,
    `마지막 fatal: ${outage.lastFatal ?? '기록 없음'}`,
    '복구 방법: journalctl -u devserver -n 50, 수동 롤백은 15 8.2절을 따르세요.',
  ].join('\n');
}

async function runMonitor(cfg, deps) {
  const stateFile = path.join(cfg.updateDir, STATE_FILE);
  const outageFile = path.join(cfg.updateDir, OUTAGE_FILE);
  const state = { fails: 0, firstFailAt: null, lastNotifyAt: null, ...lib.readJson(stateFile) };
  const save = () => lib.writeJsonAtomic(stateFile, state);
  const now = deps.now();

  const reset = () => {
    state.fails = 0;
    state.firstFailAt = null;
  };

  // 업데이트 중이거나 `systemctl stop`으로 멈춰 둔 상태는 제외한다.
  if (updateInProgress(cfg)) {
    reset();
    save();
    return { action: 'skip_updating' };
  }
  const unit = await deps.unitState();
  if (unit === 'inactive') {
    reset();
    save();
    return { action: 'skip_stopped' };
  }

  if (await deps.health()) {
    reset();
    state.lastNotifyAt = null;
    save();
    const open = lib.readJson(outageFile);
    if (open && open.endedAt === null) {
      lib.writeJsonAtomic(outageFile, { ...open, endedAt: now });
      return { action: 'recovered' };
    }
    return { action: 'ok' };
  }

  if (state.fails === 0) state.firstFailAt = now;
  state.fails += 1;
  if (state.fails < FAIL_LIMIT) {
    save();
    return { action: 'fail_counted' };
  }

  let outage = lib.readJson(outageFile);
  if (!outage || outage.endedAt !== null) {
    outage = {
      version: 1,
      startedAt: state.firstFailAt ?? now,
      endedAt: null,
      runningVersion: runningVersion(cfg),
      lastFatal: lastFatalLine(cfg),
    };
    lib.writeJsonAtomic(outageFile, outage);
    state.lastNotifyAt = null;
  } else if (outage.lastFatal === null) {
    const fatal = lastFatalLine(cfg);
    if (fatal) {
      outage = { ...outage, lastFatal: fatal };
      lib.writeJsonAtomic(outageFile, outage);
    }
  }

  let action = 'outage_ongoing';
  if (state.lastNotifyAt === null || now - state.lastNotifyAt >= RENOTIFY_MS) {
    await deps.slack(message(cfg, outage, now));
    // Slack이 없거나 실패해도 같은 주기로만 다시 시도한다(매분 반복하지 않음).
    state.lastNotifyAt = now;
    action = 'notified';
  }
  save();
  return { action };
}

async function main() {
  const cfg = lib.loadConfig();
  const r = await runMonitor(cfg, createDeps(cfg));
  process.stdout.write(`monitor: ${r.action}\n`);
  return 0;
}

module.exports = { runMonitor, createDeps, lastFatalLine, message, FAIL_LIMIT, RENOTIFY_MS };

if (require.main === module) {
  main().then(
    (code) => process.exit(code),
    (e) => {
      process.stderr.write(`monitor 오류: ${e && e.stack ? e.stack : e}\n`);
      process.exit(1);
    },
  );
}
