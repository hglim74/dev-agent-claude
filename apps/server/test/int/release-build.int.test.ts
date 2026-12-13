import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { FakeToolRunner } from '../../src/adapters/deploy/tool-runner.js';
import { SystemGitCli } from '../../src/adapters/git/index.js';
import {
  buildDeployEnv,
  computeBuildFilesDigest,
  maskSigningValues,
  prepareBuildWorktree,
  runReleaseBuild,
  verifyPinned,
  type ReleaseBuildInput,
} from '../../src/engine/release/index.js';
import { git } from '../harness/bare-repo.js';
import { getTestRoot } from '../harness/test-root.js';

// Step 54: 10 5절·7.3절 — 배포 빌드(TS-REL 빌드), 산출물 검사, 대상 commit 고정(PIN-1). 실제 git, 가짜 도구.

const FP = 'AA'.repeat(32);
let seq = 0;
const g = new SystemGitCli();

function repo(): { dir: string; sha: string } {
  const dir = path.join(getTestRoot().root, `rb-${++seq}`);
  fs.mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.name', 't');
  git(dir, 'config', 'user.email', 't@example.invalid');
  fs.writeFileSync(path.join(dir, 'app.txt'), 'a\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'init');
  git(dir, 'tag', '-a', 'v1.0.0', '-m', 'r');
  return { dir, sha: git(dir, 'rev-parse', 'HEAD').trim() };
}

const tools = (
  manifest = '<manifest package="com.x" android:versionCode="3" android:versionName="1.0.0"/>',
) =>
  new FakeToolRunner([
    { match: (c) => c === 'jarsigner', result: { code: 0, stdout: 'jar verified.', stderr: '' } },
    { match: (c) => c === 'keytool', result: { code: 0, stdout: `SHA256: ${FP}`, stderr: '' } },
    { match: (c) => c === 'java', result: { code: 0, stdout: manifest, stderr: '' } },
  ]);

function input(dir: string, sha: string, over: Partial<ReleaseBuildInput> = {}): ReleaseBuildInput {
  const art = 'app/build/outputs/bundle/release/app-release.aab';
  return {
    git: g,
    cwd: dir,
    tag: 'v1.0.0',
    tagCommitSha: sha,
    buildCommand: 'build',
    artifactRel: art,
    target: 'google_play',
    signing: null,
    runCommand: async () => {
      fs.mkdirSync(path.dirname(path.join(dir, art)), { recursive: true });
      fs.writeFileSync(path.join(dir, art), 'aab');
      return { code: 0, tail: 'ok', timedOut: false };
    },
    inspect: {
      expectedPackageName: 'com.x',
      expectedVersionName: '1.0.0',
      expectedVersionCode: 3,
      expectedCertSha256: FP,
      bundletoolJar: '/b.jar',
    },
    tools: tools(),
    now: () => Date.now() - 5_000,
    sleep: () => Promise.resolve(),
    patchDir: path.join(dir, '..', 'patches'),
    ...over,
  };
}

describe('릴리즈 빌드 (10 5절)', { timeout: 30_000 }, () => {
  it('이전 산출물·추적 안 되는 build 폴더를 지우고 빌드 → 검사 통과', async () => {
    const { dir, sha } = repo();
    const old = path.join(dir, 'app/build/outputs/bundle/release/app-release.aab');
    fs.mkdirSync(path.dirname(old), { recursive: true });
    fs.writeFileSync(old, 'OLD');
    fs.mkdirSync(path.join(dir, 'build'));
    fs.writeFileSync(path.join(dir, 'build/stale'), 's');
    let sawStale = true;
    const r = await runReleaseBuild(
      input(dir, sha, {
        runCommand: async () => {
          sawStale = fs.existsSync(path.join(dir, 'build/stale')) || fs.existsSync(old);
          fs.mkdirSync(path.dirname(old), { recursive: true });
          fs.writeFileSync(old, 'NEW');
          return { code: 0, tail: 'ok', timedOut: false };
        },
      }),
    );
    expect(sawStale).toBe(false);
    expect(r.ok).toBe(true);
  });

  it('Git 추적 산출물 경로는 지우지 않고 실패', async () => {
    const { dir, sha } = repo();
    expect((await prepareBuildWorktree(g, dir, 'app.txt')).ok).toBe(false);
    expect((await prepareBuildWorktree(g, dir, '../x')).ok).toBe(false);
    const r = await runReleaseBuild(input(dir, sha, { artifactRel: 'app.txt' }));
    expect(r).toMatchObject({ ok: false, stage: 'prepare' });
  });

  it('PIN-1: HEAD·태그·깨끗함', async () => {
    const { dir, sha } = repo();
    expect((await verifyPinned(g, dir, 'v1.0.0', sha, { requireClean: true })).ok).toBe(true);
    fs.writeFileSync(path.join(dir, 'dirty.txt'), 'x');
    expect((await verifyPinned(g, dir, 'v1.0.0', sha, { requireClean: true })).ok).toBe(false);
    expect((await verifyPinned(g, dir, 'v1.0.0', sha, { requireClean: false })).ok).toBe(true);
    expect((await verifyPinned(g, dir, 'v1.0.0', 'f'.repeat(40), { requireClean: false })).ok).toBe(
      false,
    );
    expect((await verifyPinned(g, dir, 'nope', sha, { requireClean: false })).ok).toBe(false);
    fs.writeFileSync(path.join(dir, 'app.txt'), 'b\n');
    git(dir, 'commit', '-q', '-am', 'later');
    const moved = await verifyPinned(g, dir, 'v1.0.0', sha, { requireClean: false });
    expect(moved).toMatchObject({ ok: false });
  });

  it('빌드 실패·시간 초과·캐시 락 1회 재실행', async () => {
    const { dir, sha } = repo();
    const fail = await runReleaseBuild(
      input(dir, sha, { runCommand: async () => ({ code: 2, tail: 'x', timedOut: false }) }),
    );
    expect(fail).toMatchObject({ ok: false, stage: 'command' });
    const slow = await runReleaseBuild(
      input(dir, sha, { runCommand: async () => ({ code: null, tail: '', timedOut: true }) }),
    );
    expect(slow).toMatchObject({ ok: false, message: expect.stringContaining('제한 시간') });
    let n = 0;
    const slept: number[] = [];
    const base = input(dir, sha);
    const retried = await runReleaseBuild({
      ...base,
      sleep: async (ms) => void slept.push(ms),
      runCommand: async (c) =>
        ++n === 1
          ? { code: 1, tail: 'Timeout waiting to lock build', timedOut: false }
          : base.runCommand(c),
    });
    expect(retried.ok).toBe(true);
    expect(n).toBe(2);
    expect(slept).toEqual([30_000]);
    n = 0;
    const twice = await runReleaseBuild({
      ...base,
      runCommand: async () => (
        ++n,
        { code: 1, tail: 'Timeout waiting to lock x', timedOut: false }
      ),
    });
    expect(twice.ok).toBe(false);
    expect(n).toBe(2);
  });

  it('AC-3 불일치는 inspect 단계 실패, 빌드가 바꾼 추적 파일은 되돌리고 경고(AC-5)', async () => {
    const { dir, sha } = repo();
    const bad = await runReleaseBuild(
      input(dir, sha, {
        tools: tools(
          '<manifest package="com.y" android:versionCode="3" android:versionName="1.0.0"/>',
        ),
      }),
    );
    expect(bad).toMatchObject({
      ok: false,
      stage: 'inspect',
      message: expect.stringContaining('앱 ID 불일치: com.y'),
    });
    const base = input(dir, sha);
    const r = await runReleaseBuild({
      ...base,
      runCommand: async (c) => {
        fs.writeFileSync(path.join(dir, 'app.txt'), 'CHANGED\n');
        return base.runCommand(c);
      },
    });
    expect(r.ok && r.warnings.some((w) => w.startsWith('AC-5'))).toBe(true);
    expect(fs.readFileSync(path.join(dir, 'app.txt'), 'utf8')).toBe('a\n');
    expect(
      fs.existsSync(path.join(dir, '..', 'patches', 'build-changed-tracked-files.patch')),
    ).toBe(true);
  });

  it('target=none은 검사 없이 산출물 경로만 돌려준다', async () => {
    const { dir, sha } = repo();
    const r = await runReleaseBuild(input(dir, sha, { target: 'none' }));
    expect(r).toMatchObject({ ok: true, inspect: null });
  });
});

describe('서명 값 전달·가리기 (10 9.2절, 5.3절)', () => {
  it('Gradle 캐시·데몬 끔, 서명 값은 주어졌을 때만', () => {
    const none = buildDeployEnv({
      base: { HOME: '/h', ANDROID_KEYSTORE_PASSWORD: 'leak' },
      portSlot: 2,
    });
    expect(none.GRADLE_OPTS).toBe('-Dorg.gradle.daemon=false -Dorg.gradle.caching=false');
    expect(none.ANDROID_KEYSTORE_PASSWORD).toBeUndefined();
    expect(none.PORT).toBeDefined();
    const s = {
      keystorePath: '/k.jks',
      keystorePassword: 'storepw',
      keyAlias: 'upload',
      keyPassword: 'keypw1',
    };
    const env = buildDeployEnv({ base: {}, portSlot: null, signing: s });
    expect(env).toMatchObject({
      ANDROID_KEYSTORE_PATH: '/k.jks',
      ANDROID_KEYSTORE_PASSWORD: 'storepw',
      ANDROID_KEY_ALIAS: 'upload',
      ANDROID_KEY_PASSWORD: 'keypw1',
    });
    expect(maskSigningValues('pw=storepw alias=upload k=keypw1', s)).toBe('pw=*** alias=*** k=***');
  });

  it('빌드 관련 파일 digest는 내용이 바뀌면 달라진다', async () => {
    const { dir } = repo();
    fs.writeFileSync(path.join(dir, 'build.gradle'), 'a');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'g');
    const a = await computeBuildFilesDigest(g, dir, 'main');
    fs.writeFileSync(path.join(dir, 'app.txt'), 'zz');
    git(dir, 'commit', '-q', '-am', 'nongradle');
    expect(await computeBuildFilesDigest(g, dir, 'main')).toBe(a);
    fs.writeFileSync(path.join(dir, 'build.gradle'), 'b');
    git(dir, 'commit', '-q', '-am', 'gradle');
    expect(await computeBuildFilesDigest(g, dir, 'main')).not.toBe(a);
  });
});
