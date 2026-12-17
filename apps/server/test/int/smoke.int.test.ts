import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { AdminIo } from '../../src/cli/admin.js';
import { LOCAL_MIN_FREE_BYTES, runCheck } from '../../src/cli/check.js';
import { runInit } from '../../src/cli/init.js';
import { loadServerEnv } from '../../src/config/server-env.js';
import { SMOKE_ROOT_ENV, runSmoke, smokeServerEnv } from '../../src/smoke.js';
import { getTestRoot } from '../harness/test-root.js';

// Step 52: 시험 기동 `--smoke`(21 8.2절 3단계)와 `devserver check --local`(7단계), 배포 파일.

const DEPLOY = path.resolve(__dirname, '../../../../deploy');

function io(): AdminIo & { lines: string[] } {
  const lines: string[] = [];
  return {
    lines,
    out: (l) => lines.push(l),
    err: (l) => lines.push(l),
    prompt: () => Promise.resolve(''),
    promptSecret: () => Promise.resolve(''),
  };
}

describe('--smoke 시험 기동', () => {
  it('임시 데이터 폴더에서 마이그레이션과 /healthz를 확인하고 SMOKE_OK를 출력한다', async () => {
    const root = fs.mkdtempSync(path.join(getTestRoot().root, 'smoke-'));
    const out: string[] = [];
    const code = await runSmoke({ [SMOKE_ROOT_ENV]: path.join(root, 'data') }, (l) => out.push(l));
    expect(out.join('\n')).toMatch(/^SMOKE_OK port=\d+$/);
    expect(code).toBe(0);
    expect(fs.existsSync(path.join(root, 'data', 'db', 'devserver.sqlite'))).toBe(true);
  });

  it('데이터 폴더가 지정되지 않았거나 상대 경로면 실패한다', async () => {
    const out: string[] = [];
    expect(await runSmoke({}, (l) => out.push(l))).toBe(1);
    expect(await runSmoke({ [SMOKE_ROOT_ENV]: 'rel/path' }, (l) => out.push(l))).toBe(1);
    expect(out.every((l) => l.startsWith('SMOKE_FAIL'))).toBe(true);
  });

  it('깨진 DB 사본이면 SMOKE_FAIL로 끝난다(운영에 영향 없음)', async () => {
    const root = fs.mkdtempSync(path.join(getTestRoot().root, 'smoke-bad-'));
    fs.mkdirSync(path.join(root, 'db'), { recursive: true });
    fs.writeFileSync(path.join(root, 'db', 'devserver.sqlite'), 'this is not sqlite '.repeat(200));
    const out: string[] = [];
    expect(await runSmoke({ [SMOKE_ROOT_ENV]: root }, (l) => out.push(l))).toBe(1);
    expect(out.join('\n')).toContain('SMOKE_FAIL');
  });

  it('시험용 설정은 운영 비밀·외부 설정을 쓰지 않는다', () => {
    const env = smokeServerEnv('/tmp/x');
    expect(env.DATA_ROOT).toBe('/tmp/x');
    expect(env.SLACK_BOT_TOKEN).toBeUndefined();
    expect(env.SLACK_WEBHOOK_URL).toBeUndefined();
    expect(env.PUBLIC_ORIGIN).toBe('http://127.0.0.1');
  });
});

describe('devserver check --local', () => {
  function scene() {
    const home = fs.mkdtempSync(path.join(getTestRoot().root, 'chk-'));
    runInit(io(), {
      homeDir: home,
      dataRoot: path.join(home, 'data'),
      systemRepoPath: path.join(home, 'repo'),
    });
    fs.mkdirSync(path.join(home, 'repo', '.git'), { recursive: true });
    const tools = { check: () => Promise.reject(new Error('--local은 도구를 부르지 않는다')) };
    return {
      homeDir: home,
      loadEnv: () => loadServerEnv({ homeDir: home }),
      loadKey: () => undefined,
      tools,
      sandbox: () => Promise.resolve({ ok: true, failures: [], reason: null }),
      runs: () => Promise.resolve(false),
      local: true,
      buildInfo: () => ({ commit: 'c'.repeat(40), builtAt: '2026-12-17T00:00:00Z', dirty: false }),
      headCommit: () => Promise.resolve('c'.repeat(40)),
    };
  }

  it('도구(claude·gh)를 검사하지 않고 디스크 여유를 본다', async () => {
    const out = io();
    expect(await runCheck(out, { ...scene(), freeBytes: () => LOCAL_MIN_FREE_BYTES })).toBe(0);
    const text = out.lines.join('\n');
    expect(text).toContain('[통과] DATA_ROOT 디스크 여유');
    expect(text).not.toContain('도구');
  });

  it('디스크 여유가 부족하거나 읽을 수 없으면 실패한다', async () => {
    const low = io();
    expect(await runCheck(low, { ...scene(), freeBytes: () => 10 })).toBe(1);
    expect(low.lines.join('\n')).toContain('[실패] DATA_ROOT 디스크 여유');
    const bad = io();
    expect(
      await runCheck(bad, {
        ...scene(),
        freeBytes: () => {
          throw new Error('statfs 실패');
        },
      }),
    ).toBe(1);
    expect(bad.lines.join('\n')).toContain('statfs 실패');
  });

  it('빌드 정보 항목: 일치하면 통과, HEAD가 다르면 경고(실패)', async () => {
    const ok = io();
    expect(await runCheck(ok, { ...scene(), freeBytes: () => LOCAL_MIN_FREE_BYTES })).toBe(0);
    expect(ok.lines.join('\n')).toContain('[통과] 빌드 정보');
    const stale = io();
    const code = await runCheck(stale, {
      ...scene(),
      freeBytes: () => LOCAL_MIN_FREE_BYTES,
      headCommit: () => Promise.resolve('d'.repeat(40)),
    });
    expect(code).toBe(1);
    expect(stale.lines.join('\n')).toContain('소스가 갱신됐지만 다시 빌드하지 않음');
  });

  it('기본 디스크 읽기로도 동작한다', async () => {
    const out = io();
    await runCheck(out, scene());
    expect(out.lines.join('\n')).toContain('DATA_ROOT 디스크 여유');
  });
});

describe('deploy 파일(15 5.12절)', () => {
  const read = (n: string): string => fs.readFileSync(path.join(DEPLOY, n), 'utf8');

  it('path·service·timer unit은 15 5.12절의 핵심 값을 가진다', () => {
    expect(read('devserver-updater.path')).toContain(
      'PathExists=/home/hennylim/.local/share/devserver/update/request.json',
    );
    expect(read('devserver-updater.path')).toContain('Unit=devserver-updater.service');
    const svc = read('devserver-updater.service');
    for (const l of [
      'Type=oneshot',
      'User=hennylim',
      'ExecStart=/usr/bin/node /usr/local/lib/devserver-updater/updater.js',
      'NoNewPrivileges=yes',
      'UMask=0077',
      'TimeoutStartSec=infinity',
    ]) {
      expect(svc).toContain(l);
    }
    const mon = read('devserver-monitor.service');
    expect(mon).toContain('Type=oneshot');
    expect(mon).toContain('User=hennylim');
    expect(mon).toContain('/usr/local/lib/devserver-updater/monitor.js');
    const timer = read('devserver-monitor.timer');
    expect(timer).toContain('OnBootSec=2min');
    expect(timer).toContain('OnUnitActiveSec=1min');
  });

  it('polkit 규칙은 devserver.service의 start·stop·restart만 허용한다(SEC-41)', () => {
    const rules = read('49-devserver-updater.rules');
    expect(rules).toContain("action.lookup('unit') == 'devserver.service'");
    expect(rules).toContain("['start', 'stop', 'restart']");
    expect(rules).toContain("subject.user == 'hennylim'");
    expect(rules).not.toMatch(/Result\.YES[\s\S]*Result\.YES/);
  });

  it('updater 폴더는 의존성이 없고 CommonJS다', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(DEPLOY, 'updater', 'package.json'), 'utf8'));
    expect(pkg.type).toBe('commonjs');
    expect(pkg.dependencies).toBeUndefined();
    for (const f of ['updater.js', 'monitor.js', 'lib.js']) {
      const src = fs.readFileSync(path.join(DEPLOY, 'updater', f), 'utf8');
      const mods = [...src.matchAll(/require\('([^']+)'\)/g)].map((m) => m[1]);
      for (const m of mods) expect(/^(node:|\.\/)/.test(m ?? '')).toBe(true);
    }
  });
});
