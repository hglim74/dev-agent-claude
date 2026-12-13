import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { getTestRoot } from '../../../test/harness/test-root.js';
import { FakeToolRunner } from '../../adapters/deploy/tool-runner.js';
import { inspectAndroidBundle, parseCertSha256, parseManifest } from './inspect.js';

const FP =
  'AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99';
const manifest = (code: number, name: string, pkg = 'com.example.shop'): string =>
  `<manifest package="${pkg}" android:versionCode="${code}" android:versionName="${name}"/>`;

function tools(
  over: { verified?: boolean; cert?: string; manifest?: string } = {},
): FakeToolRunner {
  return new FakeToolRunner([
    {
      match: (c) => c === 'jarsigner',
      result: {
        code: over.verified === false ? 1 : 0,
        stdout: over.verified === false ? '' : 'jar verified.',
        stderr: '',
      },
    },
    {
      match: (c) => c === 'keytool',
      result: { code: 0, stdout: over.cert ?? `Owner: CN=Me\n\tSHA256: ${FP}\n`, stderr: '' },
    },
    {
      match: (c) => c === 'java',
      result: { code: 0, stdout: over.manifest ?? manifest(12, '1.2.0'), stderr: '' },
    },
  ]);
}

function setup(): { file: string; base: Parameters<typeof inspectAndroidBundle>[0] } {
  const dir = fs.mkdtempSync(path.join(getTestRoot().root, 'inspect-'));
  const file = path.join(dir, 'app-release.aab');
  fs.writeFileSync(file, 'aab');
  return {
    file,
    base: {
      artifactPath: file,
      buildStartedAtMs: Date.now() - 60_000,
      expectedPackageName: 'com.example.shop',
      expectedVersionName: '1.2.0',
      expectedVersionCode: 12,
      expectedCertSha256: FP.toLowerCase(),
      bundletoolJar: '/opt/bundletool.jar',
    },
  };
}

describe('산출물 검사 AC-1~4 [FR-REL-3]', () => {
  it('모두 통과', async () => {
    const { base } = setup();
    const r = await inspectAndroidBundle(base, tools());
    expect(r.ok).toBe(true);
    expect(r.facts).toMatchObject({ packageName: 'com.example.shop', versionCode: 12 });
  });
  it('AC-1: 파일 없음·빌드 이전 파일', async () => {
    const { base, file } = setup();
    const missing = await inspectAndroidBundle({ ...base, artifactPath: `${file}.no` }, tools());
    expect(missing.failures[0]?.message).toContain('산출물이 없습니다');
    const old = await inspectAndroidBundle(
      { ...base, buildStartedAtMs: Date.now() + 60_000 },
      tools(),
    );
    expect(old.failures.some((f) => f.id === 'AC-1')).toBe(true);
  });
  it('AC-2: 서명 안 됨·디버그 키·지문 불일치', async () => {
    const { base } = setup();
    expect((await inspectAndroidBundle(base, tools({ verified: false }))).failures[0]?.id).toBe(
      'AC-2',
    );
    const dbg = await inspectAndroidBundle(
      base,
      tools({ cert: 'Owner: CN=Android Debug, O=Android' }),
    );
    expect(dbg.failures[0]?.message).toBe('디버그 키로 서명되었습니다');
    const other = await inspectAndroidBundle({ ...base, expectedCertSha256: '00:11' }, tools());
    expect(other.failures[0]?.message).toContain('업로드 키');
    const none = await inspectAndroidBundle({ ...base, expectedCertSha256: null }, tools());
    expect(none.ok).toBe(true);
    expect(none.warnings).toHaveLength(1);
  });
  it('AC-3·4: 앱 ID·버전 불일치', async () => {
    const { base } = setup();
    const r = await inspectAndroidBundle(
      base,
      tools({ manifest: manifest(11, '1.1.0', 'com.other') }),
    );
    expect(r.failures.map((f) => f.id)).toEqual(['AC-3', 'AC-4', 'AC-4']);
    expect(r.failures[0]?.message).toBe('앱 ID 불일치: com.other');
    expect(r.failures[1]?.message).toBe('versionCode 11, 요청 12');
  });
  it('파서', () => {
    expect(parseCertSha256(`SHA256: ${FP}`)).toBe(FP.replace(/:/g, ''));
    expect(parseManifest(manifest(3, '0.1.0'))).toEqual({
      packageName: 'com.example.shop',
      versionCode: 3,
      versionName: '0.1.0',
    });
  });
});
