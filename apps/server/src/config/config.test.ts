import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { getTestRoot } from '../../test/harness/test-root.js';
import { buildDefaults, stackCommandDefaults } from './defaults.js';
import { validatePathSettings } from './effective.js';
import { getEffective, mergeLayers } from './merge.js';
import {
  isKeyAllowedAt,
  keysForLayer,
  validateCrossKeys,
  validateLayerPatch,
  validateValue,
} from './schema.js';
import {
  ServerEnvError,
  loadServerEnv,
  parseServerEnvText,
  redactServerEnv,
} from './server-env.js';

const base = () => path.join(getTestRoot().root, 'cfg-unit');
const home = () => os.homedir();
const ctx = () => ({ dataRoot: path.join(base(), 'data'), homeDir: home() });
const defaults = () => buildDefaults(ctx());

describe('설정 병합(02 9.1절)', () => {
  it('기본값 → 전역 → 프로젝트 → 티켓 순으로 덮어쓰고 출처를 표시한다', () => {
    const eff = mergeLayers({
      defaults: defaults(),
      global: { 'maxTurns.step': 25, model: 'g-model', maxRetries: 5 },
      project: { 'maxTurns.step': 40, model: 'p-model' },
      tickets: [{ model: 't-model' }],
    });
    expect(eff.values['maxTurns.step']).toBe(40);
    expect(eff.sources['maxTurns.step']).toBe('project');
    expect(eff.values['model']).toBe('t-model');
    expect(eff.sources['model']).toBe('ticket');
    expect(eff.values['maxRetries']).toBe(5);
    expect(eff.sources['maxRetries']).toBe('global');
    expect(eff.sources['onConflict']).toBe('default');
  });

  it('02 9.2절 예: 전역 25, 프로젝트 40, 티켓 미지정이면 40(출처 프로젝트)', () => {
    const eff = mergeLayers({
      defaults: defaults(),
      global: { 'maxTurns.step': 25 },
      project: { 'maxTurns.step': 40 },
      tickets: [{}],
    });
    expect(getEffective<number>(eff, 'maxTurns.step')).toBe(40);
    expect(eff.sources['maxTurns.step']).toBe('project');
  });

  it('null 값은 상위 계층 값을 상속한다', () => {
    const eff = mergeLayers({
      defaults: defaults(),
      global: { model: 'g' },
      project: { model: null },
      tickets: [{ model: null }],
    });
    expect(eff.values['model']).toBe('g');
    expect(eff.sources['model']).toBe('global');
  });

  it('하위 티켓은 상위 티켓의 값을 상속하고 자기 값이 우선한다', () => {
    const eff = mergeLayers({
      defaults: defaults(),
      tickets: [{ maxRetries: 4, onConflict: 'pause' }, { maxRetries: 1 }],
    });
    expect(eff.values['maxRetries']).toBe(1);
    expect(eff.values['onConflict']).toBe('pause');
  });

  it('티켓 계층에서 허용되지 않은 키와 알 수 없는 키는 저장돼 있어도 무시한다', () => {
    const eff = mergeLayers({
      defaults: defaults(),
      project: { permissionStrategy: 'auto' },
      tickets: [{ permissionStrategy: 'allowed', 'maxSteps.impl': 99, bogus: 1 }],
    });
    expect(eff.values['permissionStrategy']).toBe('auto');
    expect(eff.values['maxSteps.impl']).toBe(30);
    expect(eff.values).not.toHaveProperty('bogus');
  });

  it('프로젝트 계층에서 전역 전용 키(maxConcurrentRuns)는 무시한다', () => {
    const eff = mergeLayers({ defaults: defaults(), project: { maxConcurrentRuns: 8 } });
    expect(eff.values['maxConcurrentRuns']).toBe(2);
  });

  it('입력을 변형하지 않는다', () => {
    const d = defaults();
    const before = JSON.stringify(d);
    mergeLayers({ defaults: d, global: { model: 'x' } });
    expect(JSON.stringify(d)).toBe(before);
  });
});

describe('설정 키 계층·값 검사(03 7.2절)', () => {
  it('티켓 재정의는 계층 T 키뿐이다', () => {
    expect(keysForLayer('ticket').sort()).toEqual(
      [
        'model',
        'planModel',
        'fallbackModel',
        'maxTurns.plan',
        'maxTurns.step',
        'maxTurns.spec',
        'maxBudgetUsd',
        'maxRetries',
        'onConflict',
        'specCrossCheck',
        'specOptimize',
      ].sort(),
    );
  });

  it('전역 전용·프로젝트 전용 키 분류', () => {
    expect(isKeyAllowedAt('maxConcurrentRuns', 'global')).toBe(true);
    expect(isKeyAllowedAt('maxConcurrentRuns', 'project')).toBe(false);
    expect(isKeyAllowedAt('verifyCommand', 'project')).toBe(true);
    expect(isKeyAllowedAt('verifyCommand', 'global')).toBe(false);
    expect(isKeyAllowedAt('exclusiveTests', 'project')).toBe(true);
    expect(isKeyAllowedAt('personas.impl_backend.instructions', 'project')).toBe(true);
    expect(isKeyAllowedAt('personas.impl_backend.instructions', 'ticket')).toBe(false);
    expect(isKeyAllowedAt('cleanup.startGb', 'project')).toBe(false);
  });

  it('모든 키의 내장 기본값이 자기 스키마를 통과한다', () => {
    const d = defaults();
    for (const [key, value] of Object.entries(d)) {
      const r = validateValue(key, value);
      expect(r.ok, key).toBe(true);
    }
  });

  it('범위·열거 값 위반을 거부한다', () => {
    expect(validateValue('maxTurns.step', 0).ok).toBe(false);
    expect(validateValue('maxTurns.step', 501).ok).toBe(false);
    expect(validateValue('maxTurns.step', 1.5).ok).toBe(false);
    expect(validateValue('maxRetries', 11).ok).toBe(false);
    expect(validateValue('maxConcurrentRuns', 9).ok).toBe(false);
    expect(validateValue('onConflict', 'ignore').ok).toBe(false);
    expect(validateValue('permissionStrategy', 'yolo').ok).toBe(false);
    expect(validateValue('maxBudgetUsd', 0).ok).toBe(false);
    expect(validateValue('allowedTools', []).ok).toBe(false);
    expect(validateValue('personas.impl_backend.instructions', 'x'.repeat(4001)).ok).toBe(false);
    expect(validateValue('setupCommand', 'x'.repeat(2001)).ok).toBe(false);
    expect(validateValue('worktreeCopyFiles', ['../x']).ok).toBe(false);
    expect(validateValue('worktreeCopyFiles', ['/etc/passwd']).ok).toBe(false);
    expect(validateValue('allowedRoots', []).ok).toBe(false);
    expect(validateValue('allowedRoots', ['relative']).ok).toBe(false);
    expect(validateValue('nope', 1).ok).toBe(false);
    expect(validateValue('maxBudgetUsd', 1.5).ok).toBe(true);
  });

  it('변경분 검사: 허용 키만 통과하고 null은 상속 복귀로 분류, 하나라도 실패하면 전체 거부', () => {
    const ok = validateLayerPatch('project', { 'maxTurns.step': 40, model: null });
    expect(ok).toEqual({ ok: true, set: { 'maxTurns.step': 40 }, clear: ['model'] });

    const bad = validateLayerPatch('ticket', { model: 'x', permissionStrategy: 'auto', bogus: 1 });
    expect(bad.ok).toBe(false);
    if (!bad.ok)
      expect(bad.issues.map((i) => i.key).sort()).toEqual(['bogus', 'permissionStrategy']);
  });
});

describe('다중 키 조건(03 7.2절)', () => {
  it('내장 기본값은 모든 조건을 만족한다', () => {
    expect(validateCrossKeys(defaults())).toEqual([]);
  });

  it('자원 임계값 순서와 정리 기준 위반을 각각 잡는다', () => {
    const d = defaults();
    expect(validateCrossKeys({ ...d, 'resources.memory.pauseGiB': 3.5 }).map((i) => i.key)).toEqual(
      ['resources.memory'],
    );
    expect(validateCrossKeys({ ...d, 'resources.load.pause': 0.5 }).map((i) => i.key)).toEqual([
      'resources.load',
    ]);
    expect(validateCrossKeys({ ...d, 'resources.disk.assignGb': 7 }).map((i) => i.key)).toEqual([
      'resources.disk',
    ]);
    expect(validateCrossKeys({ ...d, 'cleanup.startGb': 6 }).map((i) => i.key)).toEqual([
      'cleanup',
    ]);
    expect(validateCrossKeys({ ...d, 'cleanup.targetGb': 15 }).map((i) => i.key)).toEqual([
      'cleanup',
    ]);
  });
});

describe('스택별 명령 기본값(03 7.3절)', () => {
  it('flutter·node·other 값', () => {
    expect(stackCommandDefaults('flutter').verifyCommand).toBe('flutter analyze');
    expect(stackCommandDefaults('node')['deploy.versionFile']).toBe('package.json');
    expect(stackCommandDefaults('android').buildCommand).toBe('./gradlew assembleDebug');
    expect(Object.values(stackCommandDefaults('other')).every((v) => v === '')).toBe(true);
  });
});

describe('경로 설정 검사(SEC-24)', () => {
  const vals = (over: Record<string, unknown>) => ({ ...defaults(), ...over });
  const c = () => ({ dataRoot: ctx().dataRoot, homeDir: home() });

  it('기본값은 통과한다', () => {
    expect(validatePathSettings(defaults(), c())).toEqual([]);
  });

  it('/, 홈 전체, ~/.config, ~/.ssh, dataRoot와 그 상위·하위 allowedRoots를 거부한다', () => {
    for (const root of [
      '/',
      home(),
      path.join(home(), '.config'),
      path.join(home(), '.config', 'x'),
      path.join(home(), '.ssh'),
      ctx().dataRoot,
      path.join(ctx().dataRoot, 'sub'),
      path.dirname(ctx().dataRoot),
    ]) {
      const issues = validatePathSettings(vals({ allowedRoots: [root], projectsRoot: root }), c());
      expect(
        issues.some((i) => i.key === 'allowedRoots'),
        root,
      ).toBe(true);
    }
  });

  it('dataRoot가 allowedRoots 안이면 거부한다', () => {
    const parent = path.join(base(), 'p');
    const issues = validatePathSettings(
      vals({
        allowedRoots: [parent],
        projectsRoot: parent,
        worktreeRoot: path.join(base(), 'wt'),
      }),
      { dataRoot: path.join(parent, 'data'), homeDir: home() },
    );
    expect(issues.some((i) => i.key === 'allowedRoots')).toBe(true);
  });

  it('심볼릭 링크는 실제 경로로 풀어 검사한다', () => {
    const real = path.join(base(), 'real-data');
    fs.mkdirSync(real, { recursive: true });
    const link = path.join(base(), 'link-to-data');
    fs.symlinkSync(real, link);
    const issues = validatePathSettings(vals({ allowedRoots: [link], projectsRoot: link }), {
      dataRoot: real,
      homeDir: home(),
    });
    expect(issues.some((i) => i.key === 'allowedRoots')).toBe(true);
  });

  it('projectsRoot는 allowedRoots 안, worktreeRoot는 밖이어야 한다', () => {
    const root = path.join(base(), 'proj');
    const issues = validatePathSettings(
      vals({
        allowedRoots: [root],
        projectsRoot: path.join(base(), 'elsewhere'),
        worktreeRoot: path.join(root, 'wt'),
      }),
      c(),
    );
    expect(issues.map((i) => i.key).sort()).toEqual(['projectsRoot', 'worktreeRoot']);
  });
});

const validEnv = (over: Record<string, string> = {}, drop: string[] = []): string => {
  const kv: Record<string, string> = {
    PORT: '8720',
    DATA_ROOT: path.join(base(), 'data'),
    PUBLIC_ORIGIN: 'https://dev.devcarrot26.com',
    CLIENT_IP_HEADER: 'x-forwarded-for',
    LOG_LEVEL: 'info',
    SESSION_SECRET: Buffer.alloc(32, 7).toString('base64'),
    VAPID_PUBLIC_KEY: 'pub',
    VAPID_PRIVATE_KEY: 'priv-secret',
    VAPID_SUBJECT: 'mailto:admin@example.com',
    SYSTEM_REPO_PATH: path.join(home(), 'project', 'dev-agent-claude'),
    ...over,
  };
  for (const k of drop) delete kv[k];
  return `# 주석\n\n${Object.entries(kv)
    .map(([k, v]) => `${k}=${v}`)
    .join('\n')}\n`;
};

function writeEnv(name: string, text: string, mode = 0o600): string {
  const dir = path.join(base(), 'env');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  fs.writeFileSync(file, text);
  fs.chmodSync(file, mode);
  return file;
}

describe('server.env 로드(15 4절)', () => {
  it('권한 600이면 읽고 형식에 맞게 변환한다', () => {
    const env = loadServerEnv({ file: writeEnv('ok.env', validEnv()), homeDir: home() });
    expect(env.PORT).toBe(8720);
    expect(env.LOG_LEVEL).toBe('info');
    expect(env.DATA_ROOT).toBe(path.join(base(), 'data'));
    expect(env.SLACK_BOT_TOKEN).toBeUndefined();
  });

  it('권한이 600이 아니면 기동을 거부한다(그룹·기타 읽기, 실행 비트 포함)', () => {
    for (const mode of [0o644, 0o640, 0o660, 0o700, 0o400]) {
      const file = writeEnv(`perm-${mode.toString(8)}.env`, validEnv(), mode);
      expect(() => loadServerEnv({ file, homeDir: home() }), mode.toString(8)).toThrow(/권한|600/);
    }
  });

  it('파일이 없으면 거부한다', () => {
    expect(() => loadServerEnv({ file: path.join(base(), 'none.env'), homeDir: home() })).toThrow(
      ServerEnvError,
    );
  });

  it('필수 키 누락·형식 오류를 키 이름과 함께 알리되 값은 노출하지 않는다', () => {
    const missing = writeEnv('missing.env', validEnv({}, ['PORT', 'SESSION_SECRET']));
    try {
      loadServerEnv({ file: missing, homeDir: home() });
      expect.unreachable();
    } catch (e) {
      const msg = (e as Error).message;
      expect(msg).toContain('PORT');
      expect(msg).toContain('SESSION_SECRET');
    }
    const badPort = writeEnv('badport.env', validEnv({ PORT: '99999' }));
    expect(() => loadServerEnv({ file: badPort, homeDir: home() })).toThrow(/PORT/);
    const shortSecret = writeEnv('short.env', validEnv({ SESSION_SECRET: 'c2hvcnQ=' }));
    try {
      loadServerEnv({ file: shortSecret, homeDir: home() });
      expect.unreachable();
    } catch (e) {
      expect((e as Error).message).not.toContain('c2hvcnQ=');
    }
  });

  it('줄 형식이 KEY=값이 아니면 거부한다', () => {
    expect(() => parseServerEnvText('PORT 8720')).toThrow(ServerEnvError);
    expect(parseServerEnvText('A=b=c\n#x\n\nB=')).toEqual({ A: 'b=c', B: '' });
  });

  it('DATA_ROOT가 허용 루트(~/project) 안이면 거부한다', () => {
    const file = writeEnv('dr.env', validEnv({ DATA_ROOT: path.join(home(), 'project', 'data') }));
    expect(() => loadServerEnv({ file, homeDir: home() })).toThrow(/DATA_ROOT/);
  });

  it('Slack은 봇 토큰과 채널을 함께 설정해야 한다', () => {
    const file = writeEnv('slack.env', validEnv({ SLACK_BOT_TOKEN: 'xoxb-secret' }));
    expect(() => loadServerEnv({ file, homeDir: home() })).toThrow(/SLACK_CHANNEL/);
    const both = writeEnv(
      'slack2.env',
      validEnv({ SLACK_BOT_TOKEN: 'xoxb-secret', SLACK_CHANNEL: 'C123' }),
    );
    expect(loadServerEnv({ file: both, homeDir: home() }).SLACK_CHANNEL).toBe('C123');
  });

  it('PLAY_SERVICE_ACCOUNT_FILE은 ~/.config/devserver/ 아래만 허용한다', () => {
    const okPath = path.join(home(), '.config', 'devserver', 'keys', 'play-sa.json');
    const ok = writeEnv('play-ok.env', validEnv({ PLAY_SERVICE_ACCOUNT_FILE: okPath }));
    expect(loadServerEnv({ file: ok, homeDir: home() }).PLAY_SERVICE_ACCOUNT_FILE).toBe(okPath);
    const bad = writeEnv('play-bad.env', validEnv({ PLAY_SERVICE_ACCOUNT_FILE: '/etc/play.json' }));
    expect(() => loadServerEnv({ file: bad, homeDir: home() })).toThrow(
      /PLAY_SERVICE_ACCOUNT_FILE/,
    );
  });

  it('진단 출력은 비밀값을 "설정됨"으로 가린다', () => {
    const env = loadServerEnv({ file: writeEnv('red.env', validEnv()), homeDir: home() });
    const red = redactServerEnv(env);
    expect(red['SESSION_SECRET']).toBe('설정됨');
    expect(red['VAPID_PRIVATE_KEY']).toBe('설정됨');
    expect(red['PORT']).toBe(8720);
    expect(JSON.stringify(red)).not.toContain('priv-secret');
  });

  it('process.env를 바꾸지 않는다', () => {
    const before = { ...process.env };
    loadServerEnv({ file: writeEnv('pe.env', validEnv()), homeDir: home() });
    expect(process.env).toEqual(before);
  });
});
