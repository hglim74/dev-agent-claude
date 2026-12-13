'use strict';
// 15 5.12절·21 8·9절: updater.js와 monitor.js가 함께 쓰는 보조 함수. npm 의존성 없음(Node 내장 모듈만).

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const https = require('node:https');
const { spawn } = require('node:child_process');

/** `KEY=값` 형식(따옴표 없음)의 server.env를 읽는다. 없거나 못 읽으면 빈 객체. */
function parseEnvFile(file) {
  const out = {};
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return out;
  }
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const i = line.indexOf('=');
    if (i <= 0) continue;
    out[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return out;
}

/** 환경 변수와 server.env에서 설정을 모은다. 시험은 `env`로 모든 값을 덮어쓴다. */
function loadConfig(env = process.env) {
  const home = env.HOME || os.homedir();
  const configDir = env.DEVSERVER_CONFIG_DIR || path.join(home, '.config', 'devserver');
  const se = parseEnvFile(path.join(configDir, 'server.env'));
  const dataRoot = env.DATA_ROOT || se.DATA_ROOT || path.join(home, '.local', 'share', 'devserver');
  const appRoot = env.DEVSERVER_APP_ROOT || path.join(home, 'apps', 'devserver');
  return {
    home,
    configDir,
    dataRoot,
    updateDir: path.join(dataRoot, 'update'),
    appRoot,
    currentLink: path.join(appRoot, 'current'),
    releasesDir: path.join(appRoot, 'releases'),
    cacheDir: path.join(dataRoot, 'cache', '_updater'),
    backupRoot: env.DEVSERVER_BACKUP_DIR || path.join(dataRoot, 'backups'),
    repoPath: env.SYSTEM_REPO_PATH || se.SYSTEM_REPO_PATH || path.join(appRoot, 'repo'),
    port: Number(env.PORT || se.PORT || 8720),
    healthUrl:
      env.DEVSERVER_HEALTH_URL || `http://127.0.0.1:${env.PORT || se.PORT || 8720}/healthz`,
    unit: env.DEVSERVER_UNIT || 'devserver',
    slack: {
      botToken: env.SLACK_BOT_TOKEN || se.SLACK_BOT_TOKEN || null,
      channel: env.SLACK_CHANNEL || se.SLACK_CHANNEL || null,
      webhookUrl: env.SLACK_WEBHOOK_URL || se.SLACK_WEBHOOK_URL || null,
    },
    secrets: ['SESSION_SECRET', 'VAPID_PRIVATE_KEY', 'SLACK_BOT_TOKEN', 'SLACK_WEBHOOK_URL']
      .map((k) => env[k] || se[k])
      .filter(Boolean),
    sandbox: env.UPDATER_SANDBOX === 'none' ? 'none' : 'bwrap',
    buildCommand: env.UPDATER_BUILD_COMMAND || 'npm ci && npm run build',
    systemctl: env.UPDATER_SYSTEMCTL || 'systemctl',
    node: env.UPDATER_NODE || process.execPath,
    tmpDir: env.UPDATER_TMPDIR || os.tmpdir(),
  };
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return undefined;
  }
}

/** 임시 파일에 쓴 뒤 이름을 바꿔 서버가 반쯤 쓴 파일을 읽지 않게 한다. */
function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/** Slack 토큰·긴 비밀값·Bearer 값을 가린다(마스킹은 알림 직전에 한 번 더 한다). */
function mask(text, secrets = []) {
  let s = String(text);
  for (const v of secrets) if (v && v.length >= 6) s = s.split(v).join('***');
  s = s.replace(/xox[a-z]-[A-Za-z0-9-]+/g, '***');
  s = s.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer ***');
  s = s.replace(/((?:token|secret|password|key)["']?\s*[:=]\s*["']?)[^\s"',}]+/gi, '$1***');
  return s;
}

function request(url, { method = 'GET', headers = {}, body = null, timeoutMs = 5000 } = {}) {
  return new Promise((resolve) => {
    let u;
    try {
      u = new URL(url);
    } catch {
      resolve({ status: 0, body: '' });
      return;
    }
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.request(u, { method, headers, timeout: timeoutMs }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () =>
        resolve({ status: res.statusCode || 0, body: Buffer.concat(chunks).toString('utf8') }),
      );
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', () => resolve({ status: 0, body: '' }));
    if (body) req.write(body);
    req.end();
  });
}

/** `/healthz`가 200이면 true. 본문에는 의미가 없다(SEC-9). */
async function checkHealth(url, timeoutMs = 3000) {
  const r = await request(url, { timeoutMs });
  return r.status === 200;
}

/** Slack으로 직접 알린다(설정이 없으면 false, journal에만 남는다). 실패해도 예외를 던지지 않는다. */
async function sendSlack(cfg, text) {
  const body = mask(text, cfg.secrets).slice(0, 3000);
  const s = cfg.slack;
  try {
    if (s.botToken && s.channel) {
      const r = await request('https://slack.com/api/chat.postMessage', {
        method: 'POST',
        headers: {
          'content-type': 'application/json; charset=utf-8',
          authorization: `Bearer ${s.botToken}`,
        },
        body: JSON.stringify({ channel: s.channel, text: body }),
        timeoutMs: 10000,
      });
      return r.status === 200;
    }
    if (s.webhookUrl) {
      const r = await request(s.webhookUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: body }),
        timeoutMs: 10000,
      });
      return r.status >= 200 && r.status < 300;
    }
  } catch {
    return false;
  }
  return false;
}

/** 인자 배열로 실행해 종료 코드와 출력을 모은다. 제한 시간이 지나면 프로세스 그룹을 죽인다. */
function run(cmd, args, { cwd, env, timeoutMs = 60_000, input } = {}) {
  return new Promise((resolve) => {
    let out = '';
    let timedOut = false;
    let child;
    try {
      child = spawn(cmd, args, {
        cwd,
        env: env || process.env,
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: true,
      });
    } catch (e) {
      resolve({ code: 127, out: String(e.message), timedOut: false });
      return;
    }
    const cap = (d) => {
      out = (out + d.toString('utf8')).slice(-20_000);
    };
    child.stdout.on('data', cap);
    child.stderr.on('data', cap);
    child.stdin.on('error', () => undefined);
    child.stdin.end(input || '');
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        /* 이미 끝남 */
      }
    }, timeoutMs);
    child.on('error', (e) => {
      clearTimeout(timer);
      resolve({ code: 127, out: String(e.message), timedOut });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code: timedOut ? 124 : (code ?? 1), out, timedOut });
    });
  });
}

/** `current` 같은 링크를 원자적으로 바꾼다(임시 링크를 만든 뒤 이름을 바꿈). */
function switchLink(link, target) {
  const tmp = `${link}.new.${process.pid}`;
  fs.rmSync(tmp, { force: true });
  fs.symlinkSync(target, tmp);
  fs.renameSync(tmp, link);
}

function realpathOrNull(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return null;
  }
}

module.exports = {
  parseEnvFile,
  loadConfig,
  readJson,
  writeJsonAtomic,
  mask,
  request,
  checkHealth,
  sendSlack,
  run,
  switchLink,
  realpathOrNull,
};
