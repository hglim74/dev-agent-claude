import { generateKeyPairSync } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FakePlayServer } from '../../../test/fakes/play-server.js';
import { getTestRoot } from '../../../test/harness/test-root.js';
import {
  GooglePlayClient,
  PlayApiError,
  classifyPlayError,
  type PlayCallRecord,
} from './google-play.js';
import {
  ServiceAccountError,
  assertServiceAccountPath,
  loadServiceAccount,
  resolveServiceAccountFile,
} from './play-credentials.js';

// 10 8.2~8.4절·9.1절: Play 어댑터(토큰, edits, 재개 업로드, 재시도, 원격 조회)와 서비스 계정 경로 제한.

const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
const privatePem = keys.privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
const publicPem = keys.publicKey.export({ type: 'spki', format: 'pem' }) as string;
const PKG = 'com.example.app';

let play: FakePlayServer;
let tmp: string;

beforeEach(async () => {
  play = new FakePlayServer();
  play.verifyWith(publicPem);
  await play.start();
  tmp = fs.mkdtempSync(path.join(getTestRoot().root, 'play-'));
});
afterEach(async () => {
  await play.stop();
  fs.rmSync(tmp, { recursive: true, force: true });
});

function client(over: { sleeps?: number[]; calls?: PlayCallRecord[]; pkg?: string } = {}) {
  return new GooglePlayClient({
    serviceAccount: { client_email: 'sa@example.iam', private_key: privatePem },
    packageName: over.pkg ?? PKG,
    baseUrl: play.url,
    tokenUrl: play.tokenUrl,
    sleep: (ms) => {
      over.sleeps?.push(ms);
      return Promise.resolve();
    },
    onCall: (c) => over.calls?.push(c),
  });
}

const bundle = (code: number, body = 'x'): string => {
  const f = path.join(tmp, `app-${code}-${body.length}.aab`);
  fs.writeFileSync(f, `versionCode=${code}\n${body}`);
  return f;
};

describe('GooglePlayClient', () => {
  it('서비스 계정 JWT(RS256)로 토큰을 받고 Bearer로 호출하며 호출 기록에 토큰이 없다', async () => {
    play.addApp(PKG);
    const calls: PlayCallRecord[] = [];
    const c = client({ calls });
    const edit = await c.insertEdit();
    expect(edit).toMatch(/^edit-/);
    expect(play.calls.find((x) => x.name === 'edits.insert')?.authorization).toBe(
      'Bearer fake-access-token',
    );
    const claims = JSON.parse(
      Buffer.from(
        (play.issuedAssertions[0] as string).split('.')[1] as string,
        'base64url',
      ).toString(),
    ) as { iss: string; scope: string };
    expect(claims).toMatchObject({
      iss: 'sa@example.iam',
      scope: 'https://www.googleapis.com/auth/androidpublisher',
    });
    expect(calls.map((x) => x.method)).toEqual(['oauth.token', 'edits.insert']);
    expect(JSON.stringify(calls)).not.toContain('fake-access-token');
    await c.insertEdit();
    expect(play.count('oauth.token')).toBe(1); // 토큰 재사용
  });

  it('업로드 → 트랙 → validate → commit 후 queryRemote가 present', async () => {
    play.addApp(PKG);
    const c = client();
    const edit = await c.insertEdit();
    const b = await c.uploadBundle(edit, bundle(12));
    expect(b.versionCode).toBe(12);
    await c.updateTrack(edit, 'internal', {
      name: '1.2.0',
      versionCodes: ['12'],
      status: 'completed',
    });
    await c.validate(edit);
    await c.commit(edit);
    expect(play.writeCalls().map((x) => x.name)).toContain('edits.commit');
    const q = await c.queryRemote({
      versionCode: 12,
      track: 'internal',
      expectedStatus: 'completed',
    });
    expect(q).toMatchObject({ state: 'present', status: 'completed', bundleSha256: b.sha256 });
    // 조회용 edit은 지운다
    expect(play.count('edits.delete')).toBe(1);
  });

  it('queryRemote: absent·partial·unknown', async () => {
    play.addApp(PKG);
    const c = client();
    expect((await c.queryRemote({ versionCode: 5, track: 'internal' })).state).toBe('absent');
    play.apps.get(PKG)?.bundles.set(5, 'a'.repeat(64));
    expect(await c.queryRemote({ versionCode: 5, track: 'internal' })).toMatchObject({
      state: 'partial',
      bundleSha256: 'a'.repeat(64),
    });
    const missing = client({ pkg: 'com.none' });
    expect(await missing.queryRemote({ versionCode: 5, track: 'internal' })).toMatchObject({
      state: 'unknown',
      errorKind: 'not_found',
    });
    play.fail('edits.insert', 500, { count: 4 });
    expect(
      (await client({ sleeps: [] }).queryRemote({ versionCode: 5, track: 'internal' })).state,
    ).toBe('unknown');
  });

  it('429·5xx는 10초, 60초, 300초 뒤 최대 3회 다시 시도하고 4번째 실패면 던진다', async () => {
    play.addApp(PKG);
    const sleeps: number[] = [];
    play.fail('edits.insert', 429, { count: 2 });
    await client({ sleeps }).insertEdit();
    expect(sleeps).toEqual([10_000, 60_000]);

    const again: number[] = [];
    play.fail('edits.insert', 503, { count: 4 });
    await expect(client({ sleeps: again }).insertEdit()).rejects.toMatchObject({ kind: 'server' });
    expect(again).toEqual([10_000, 60_000, 300_000]);
  });

  it('그 밖의 4xx는 바로 실패하고 edits.commit은 자동으로 반복하지 않는다', async () => {
    play.addApp(PKG);
    const sleeps: number[] = [];
    const c = client({ sleeps });
    play.fail('edits.insert', 400, { reason: 'badRequest', message: 'nope' });
    await expect(c.insertEdit()).rejects.toBeInstanceOf(PlayApiError);
    expect(sleeps).toEqual([]);

    const edit = await c.insertEdit();
    play.fail('edits.commit', 503, { count: 5 });
    await expect(c.commit(edit)).rejects.toMatchObject({ kind: 'server' });
    expect(play.count('edits.commit')).toBe(1);
    expect(sleeps).toEqual([]);
  });

  it('commit은 ERROR_IF_IN_REVIEW를 지정한다', async () => {
    play.addApp(PKG);
    const c = client();
    const edit = await c.insertEdit();
    await c.commit(edit);
    expect(play.calls.at(-1)?.route).toContain(':commit');
  });

  it('업로드가 중간에 끊기면 받은 위치부터 이어 보낸다(재개)', async () => {
    play.addApp(PKG);
    const sleeps: number[] = [];
    const c = client({ sleeps });
    const edit = await c.insertEdit();
    play.interruptNextUpload = true;
    const f = bundle(7, 'y'.repeat(4000));
    const b = await c.uploadBundle(edit, f);
    expect(b.versionCode).toBe(7);
    expect(play.uploads).toBe(1);
    expect(sleeps).toEqual([10_000]);
    // 이어 보낸 결과가 원본과 같다
    const sha = (await import('node:crypto'))
      .createHash('sha256')
      .update(fs.readFileSync(f))
      .digest('hex');
    expect(b.sha256).toBe(sha);
  });

  it('같은 versionCode의 다른 번들은 version_conflict', async () => {
    play.addApp(PKG, { bundles: new Map([[9, 'b'.repeat(64)]]) });
    const c = client();
    const edit = await c.insertEdit();
    await expect(c.uploadBundle(edit, bundle(9))).rejects.toMatchObject({
      kind: 'version_conflict',
    });
  });
});

describe('classifyPlayError', () => {
  it('오류 사유·문구를 8.4절 분류로 바꾼다', () => {
    const c = classifyPlayError;
    expect(c(429, '')).toBe('rate_limited');
    expect(c(503, '')).toBe('server');
    expect(c(401, '')).toBe('auth');
    expect(c(403, 'The caller does not have permission')).toBe('auth');
    expect(c(404, 'Package not found')).toBe('not_found');
    expect(c(400, 'CHANGES_ALREADY_IN_REVIEW')).toBe('in_review');
    expect(c(400, 'changesNotSentForReview must be set')).toBe('not_sendable');
    expect(c(400, 'Only draft releases are allowed for a draft app')).toBe('draft_only');
    expect(c(403, 'Version code 12 has already been used.')).toBe('version_conflict');
    expect(c(400, 'APK signature does not match')).toBe('signature');
    expect(c(400, 'complete the policy declaration')).toBe('forms');
    expect(c(400, 'weird')).toBe('other');
  });
});

describe('서비스 계정 파일 경로 제한 (10 9.1절, SEC-29)', () => {
  const sa = JSON.stringify({ client_email: 'sa@example.iam', private_key: privatePem });

  function home(): string {
    const h = path.join(tmp, 'home');
    fs.mkdirSync(path.join(h, '.config', 'devserver', 'keys', 'shop'), { recursive: true });
    return h;
  }

  it('~/.config/devserver/ 아래 파일만 읽는다', () => {
    const h = home();
    const ok = path.join(h, '.config', 'devserver', 'play-sa.json');
    fs.writeFileSync(ok, sa, { mode: 0o600 });
    expect(loadServiceAccount(ok, h).client_email).toBe('sa@example.iam');

    const outside = path.join(tmp, 'sa.json');
    fs.writeFileSync(outside, sa, { mode: 0o600 });
    expect(() => assertServiceAccountPath(outside, h)).toThrow(ServiceAccountError);
    expect(() => loadServiceAccount(outside, h)).toThrow(/~\/\.config\/devserver/);
    // 폴더 자체나 상위 경로 이동(..)도 거부
    expect(() =>
      assertServiceAccountPath(path.join(h, '.config', 'devserver', '..', 'x.json'), h),
    ).toThrow(ServiceAccountError);
  });

  it('밖을 가리키는 심볼릭 링크는 해석 후 거부한다', () => {
    const h = home();
    const real = path.join(tmp, 'real.json');
    fs.writeFileSync(real, sa, { mode: 0o600 });
    const link = path.join(h, '.config', 'devserver', 'link.json');
    fs.symlinkSync(real, link);
    expect(() => loadServiceAccount(link, h)).toThrow(ServiceAccountError);
  });

  it('권한이 넓거나 형식이 틀리면 거부하고 오류에 키 내용이 없다', () => {
    const h = home();
    const wide = path.join(h, '.config', 'devserver', 'wide.json');
    fs.writeFileSync(wide, sa, { mode: 0o644 });
    // 서버(UMask=0077)에서 실행되면 mode가 0600으로 줄어든다. umask와 무관하게 넓힌다.
    fs.chmodSync(wide, 0o644);
    expect(() => loadServiceAccount(wide, h)).toThrow(/600/);
    const bad = path.join(h, '.config', 'devserver', 'bad.json');
    fs.writeFileSync(bad, '{"client_email":"x","private_key":1}', { mode: 0o600 });
    try {
      loadServiceAccount(bad, h);
      expect.unreachable();
    } catch (err) {
      expect((err as ServiceAccountError).code).toBe('invalid');
      expect((err as Error).message).not.toContain('PRIVATE KEY');
    }
  });

  it('프로젝트 파일이 전역 환경 변수보다 우선한다', () => {
    const h = home();
    const proj = path.join(h, '.config', 'devserver', 'keys', 'shop', 'play-sa.json');
    expect(resolveServiceAccountFile({ homeDir: h, slug: 'shop', envFile: '/g.json' })).toBe(
      '/g.json',
    );
    expect(resolveServiceAccountFile({ homeDir: h, slug: 'shop' })).toBeNull();
    fs.writeFileSync(proj, sa, { mode: 0o600 });
    expect(resolveServiceAccountFile({ homeDir: h, slug: 'shop', envFile: '/g.json' })).toBe(proj);
  });
});
