import { describe, expect, it } from 'vitest';
import {
  applyLockfileVersion,
  applyVersionText,
  checkVersionCode,
  isValidVersionName,
  nextPatchVersion,
  readVersionText,
  suggestVersionCode,
} from './version.js';

describe('versionName·versionCode 규칙 [FR-REL-2]', () => {
  it('versionName 형식', () => {
    expect(isValidVersionName('1.2.0')).toBe(true);
    expect(isValidVersionName('01.2.0')).toBe(false);
    expect(isValidVersionName('1.2')).toBe(false);
    expect(nextPatchVersion('1.2.9')).toBe('1.2.10');
    expect(nextPatchVersion('x')).toBeNull();
  });
  it('versionCode 제안값과 범위·원격 검사', () => {
    expect(suggestVersionCode({ fileValue: 12, dbMax: 14, remoteMax: 13 })).toBe(15);
    expect(suggestVersionCode({})).toBe(1);
    expect(checkVersionCode(0, { target: 'none', remoteMax: null }).ok).toBe(false);
    expect(checkVersionCode(2_100_000_001, { target: 'none', remoteMax: null }).ok).toBe(false);
    const low = checkVersionCode(12, { target: 'google_play', remoteMax: 12 });
    expect(low.ok === false && low.code).toBe('version_code_too_low');
    expect(checkVersionCode(12, { target: 'google_play', remoteMax: null }).ok).toBe(true);
    expect(checkVersionCode(12, { target: 'none', remoteMax: 99 }).ok).toBe(true);
  });
});

describe('버전 파일 읽기·쓰기 [FR-REL-2]', () => {
  const target = { versionName: '1.3.0', versionCode: 13 };
  it('flutter: 주석·줄바꿈 유지', () => {
    const t = 'name: x\r\nversion: 1.2.0+12  # keep\r\ndependencies:\r\n  version: 9\r\n';
    expect(readVersionText('flutter', t)).toMatchObject({ versionName: '1.2.0', versionCode: 12 });
    const r = applyVersionText('flutter', t, target);
    expect(r).toEqual({
      ok: true,
      changed: true,
      text: 'name: x\r\nversion: 1.3.0+13 # keep\r\ndependencies:\r\n  version: 9\r\n',
    });
    expect(readVersionText('flutter', 'name: x\n').ok).toBe(false);
  });
  it('android: kts·groovy 리터럴만, 변수는 거부', () => {
    const kts =
      'android {\n  defaultConfig {\n    versionCode = 12\n    versionName = "1.2.0"\n  }\n}\n';
    expect(applyVersionText('android', kts, target)).toMatchObject({
      ok: true,
      text: kts.replace('12', '13').replace('1.2.0', '1.3.0'),
    });
    const groovy = "defaultConfig {\n  versionCode 12 // c\n  versionName '1.2.0'\n}\n";
    const g = applyVersionText('android', groovy, target);
    expect(g.ok && g.text).toBe(
      "defaultConfig {\n  versionCode 13 // c\n  versionName '1.3.0'\n}\n",
    );
    const variable =
      'defaultConfig {\n  versionCode = flutter.versionCode\n  versionName = "1.2.0"\n}\n';
    const bad = readVersionText('android', variable);
    expect(bad.ok).toBe(false);
    expect(!bad.ok && bad.message).toContain('리터럴');
    const two = `${kts}${kts}`;
    expect(readVersionText('android', two).ok).toBe(false);
  });
  it('node: 최상위 version만, lock 루트 함께', () => {
    const pkg = '{\n  "name": "a",\n  "dependencies": {"version": "9"},\n  "version": "1.2.0"\n}\n';
    const r = applyVersionText('node', pkg, { versionName: '1.3.0', versionCode: null });
    expect(r.ok && r.text).toBe(pkg.replace('"1.2.0"', '"1.3.0"'));
    const lock =
      '{"name":"a","version":"1.2.0","packages":{"":{"name":"a","version":"1.2.0"},"node_modules/x":{"version":"5.0.0"}}}';
    expect(JSON.parse(applyLockfileVersion(lock, '1.3.0'))).toMatchObject({
      version: '1.3.0',
      packages: { '': { version: '1.3.0' }, 'node_modules/x': { version: '5.0.0' } },
    });
  });
  it('other: 첫 줄만, 이미 목표값이면 변경 없음', () => {
    const r = applyVersionText('other', '1.2.0\nnotes\n', {
      versionName: '1.3.0',
      versionCode: null,
    });
    expect(r.ok && r.text).toBe('1.3.0\nnotes\n');
    const same = applyVersionText('other', '1.3.0\n', { versionName: '1.3.0', versionCode: null });
    expect(same).toMatchObject({ ok: true, changed: false });
    expect(readVersionText('other', 'a b\n').ok).toBe(false);
  });
  it('versionCode 없이 flutter 적용은 거부', () => {
    const t = 'version: 1.2.0+12\n';
    expect(applyVersionText('flutter', t, { versionName: '1.3.0', versionCode: null }).ok).toBe(
      false,
    );
  });
});
