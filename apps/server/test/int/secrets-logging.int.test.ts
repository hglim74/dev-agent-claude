import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { FakeClock } from '../../src/adapters/host/clock.js';
import {
  Masker,
  collectServerEnvSecrets,
  decryptSecretToString,
  encryptSecret,
  generateMasterKey,
  loadMasterKey,
} from '../../src/config/secrets/index.js';
import {
  createAccessLogger,
  createServerLogger,
  runWithLogContext,
} from '../../src/logging/index.js';
import { getTestRoot } from '../harness/test-root.js';

// ST-6(일부): 시험 토큰을 로그에 넣고 데이터 루트 전체를 검색해도 원문이 없고,
// DB에 둘 암호문에는 평문이 없다. master.key 권한이 넓어지면 읽지 않는다.

function walk(dir: string): string[] {
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]));
}

describe('비밀값 · 로그 통합', () => {
  it('서버·접근 로그와 데이터 루트 어디에도 시험 토큰 원문이 없다', async () => {
    const root = path.join(getTestRoot().root, 'secrets-int');
    const dataRoot = path.join(root, 'data');
    const cfgDir = path.join(root, 'cfg');
    const slack = 'xoxb-' + '111122223333-AbCdEfGhIj';
    const session = 'session-secret-' + 'q'.repeat(40);
    const ghp = 'ghp_' + 'Tt1Uu2Vv3Ww4Xx5Yy6Zz7Aa8Bb9';
    const masker = new Masker(
      collectServerEnvSecrets({ SESSION_SECRET: session, SLACK_BOT_TOKEN: slack }),
    );
    const clock = new FakeClock();
    const opts = { dataRoot, level: 'debug' as const, clock, masker, appVersion: '1', bootId: 'B' };
    const server = createServerLogger(opts);
    const access = createAccessLogger(opts);

    await runWithLogContext({ requestId: 'R1', ticketKey: 'SHOP-1' }, async () => {
      await Promise.resolve();
      server.module('adapters').error('git.failed', `push 실패: ${ghp}`, {
        env: { SLACK: slack },
        err: new Error(`bad ${session}`),
      });
    });
    access.log({
      method: 'GET',
      url: `/api/v1/x?token=${ghp}`,
      status: 200,
      durationMs: 1,
      ip: '127.0.0.1',
      requestId: 'R1',
    });
    server.close();
    access.close();

    // master.key로 암호화한 값은 DB 대신 파일에 둬도 평문이 검색되지 않는다.
    const key = generateMasterKey(path.join(cfgDir, 'master.key'));
    const binding = { id: 'S1', name: 'SLACK', projectId: null, keyVersion: 1 };
    const enc = encryptSecret(loadMasterKey(path.join(cfgDir, 'master.key')), binding, slack);
    fs.writeFileSync(path.join(dataRoot, 'secret.bin'), Buffer.concat([enc.nonce, enc.ciphertext]));
    expect(decryptSecretToString(key, binding, enc)).toBe(slack);

    for (const f of walk(dataRoot)) {
      const body = fs.readFileSync(f).toString('latin1');
      for (const s of [slack, session, ghp, 'Tt1Uu2Vv3Ww4Xx5Yy6Zz']) expect(body).not.toContain(s);
    }
    const logged = fs.readFileSync(server.currentFile, 'utf8');
    expect(logged).toContain('"requestId":"R1"');
    expect(logged).toContain('"ticketKey":"SHOP-1"');
  });
});
