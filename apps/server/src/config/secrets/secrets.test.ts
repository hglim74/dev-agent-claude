import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { getTestRoot } from '../../../test/harness/test-root.js';
import {
  MASK,
  MASK_FAILED,
  Masker,
  SecretCryptoError,
  SecretPermissionError,
  MasterKeyError,
  assertSecretPermissions,
  collectServerEnvSecrets,
  decryptSecret,
  decryptSecretToString,
  encryptSecret,
  generateMasterKey,
  inspectSecretPermissions,
  loadMasterKey,
  reencryptSecret,
  buildAad,
  type SecretBinding,
} from './index.js';

let n = 0;
function tmp(): string {
  const d = path.join(getTestRoot().root, 'secrets-unit', String(++n));
  fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  fs.chmodSync(d, 0o700);
  return d;
}

// 시험용 가짜 토큰(실제 값이 아님)
const T = {
  ghp: 'ghp_' + 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4',
  ghu: 'ghu_' + 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4',
  pat: 'github_pat_' + '11ABCDEFG0abcdefghij_klmnopQRSTUV',
  xox: 'xoxb-' + '123456789012-abcdefABCDEF',
  ant: 'sk-ant-' + 'api03-AbCdEfGhIjKlMnOpQrStUv_-x',
  aiza: 'AIza' + 'SyA1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q',
  ya29: 'ya29.' + 'a0AfH6SMBxyz-_123456',
  hook: 'https://hooks.slack.com/services/' + 'T000/B000/XXXXXXXXXXXX',
  bearer: 'Bearer ' + 'abcdefghijklmnopqrstuvwxyz0123456789',
};
const PEM =
  '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAxyz\nabcdef123456\n-----END RSA PRIVATE KEY-----';

describe('SEC-32 마스킹 대상', () => {
  const m = new Masker();
  for (const [name, token] of Object.entries(T)) {
    it(`${name} 패턴을 가린다`, () => {
      const out = m.mask(`앞 ${token} 뒤`);
      expect(out).toBe(`앞 ${name === 'bearer' || name === 'hook' ? MASK : MASK} 뒤`);
      expect(out).not.toContain(token.slice(8));
    });
  }

  it('개인키 블록(여러 줄·JSON \\n 표기)을 통째로 가린다', () => {
    expect(m.mask(`x\n${PEM}\ny`)).toBe(`x\n${MASK}\ny`);
    const json = JSON.stringify({ key: PEM });
    const out = m.mask(json);
    expect(out).not.toContain('MIIEow');
    expect(out).toContain(MASK);
  });

  it('끝 표시가 없는 개인키는 BEGIN부터 끝까지 가린다', () => {
    const out = m.mask('a -----BEGIN PRIVATE KEY-----\nMIIabc');
    expect(out).toBe(`a ${MASK}`);
  });

  it('URL의 사용자:암호@를 가린다', () => {
    const out = m.mask('git clone https://bob:s3cr3tpass@github.com/x/y.git');
    expect(out).toBe(`git clone https://${MASK}@github.com/x/y.git`);
    expect(m.mask('https://github.com/x/y.git')).toBe('https://github.com/x/y.git');
  });

  it('서버가 아는 비밀값(8자 이상)을 원문 일치로 가리고 8자 미만은 무시한다', () => {
    const k = new Masker(['short', 'my-super-secret-value']);
    expect(k.knownCount).toBeGreaterThan(0);
    expect(k.mask('short my-super-secret-value')).toBe(`short ${MASK}`);
    k.removeSecret('my-super-secret-value');
    expect(k.mask('my-super-secret-value')).toBe('my-super-secret-value');
    k.addSecret(undefined);
    k.addSecret('abc');
  });

  it('JSON 이스케이프·URL 인코딩된 비밀값도 가리고 긴 값을 먼저 가린다', () => {
    const k = new Masker(['pa"ss word/1234', 'pa"ss word/12345678']);
    expect(k.mask(JSON.stringify('pa"ss word/1234'))).not.toContain('word');
    expect(k.mask(encodeURIComponent('pa"ss word/1234'))).toBe(MASK);
    expect(k.mask('pa"ss word/12345678')).toBe(MASK);
    expect(k.longestKnown).toBeGreaterThan(10);
  });

  it('빈 문자열과 평범한 문장은 그대로 둔다', () => {
    expect(m.mask('')).toBe('');
    expect(m.mask('Bearer short')).toBe('Bearer short');
  });

  it('maskSafe는 예외가 나면 대체 문구를 쓴다', () => {
    const bad = new Masker();
    bad.mask = () => {
      throw new Error('boom');
    };
    expect(bad.maskSafe('x')).toBe(MASK_FAILED);
    expect(m.maskSafe('ok')).toBe('ok');
  });
});

describe('maskValue', () => {
  const m = new Masker(['known-secret-value']);
  it('중첩 객체·배열·Error의 문자열을 가리고 민감 키는 통째로 지운다', () => {
    const cyc: Record<string, unknown> = { a: 1 };
    cyc.self = cyc;
    const out = m.maskValue({
      authorization: 'Bearer zzz',
      Cookie: 'sid=1',
      headers: { 'X-CSRF-Token': 'abc', ok: 'fine' },
      password: 'p',
      totp: '123456',
      list: [T.ghp, 1, null, true],
      err: new Error(`fail ${T.ghp}`),
      buf: Buffer.from('x'),
      cyc,
      known: 'a known-secret-value b',
    });
    expect(out.authorization).toBe(MASK);
    expect(out.Cookie).toBe(MASK);
    expect(out.headers['X-CSRF-Token']).toBe(MASK);
    expect(out.headers.ok).toBe('fine');
    expect(out.password).toBe(MASK);
    expect(out.totp).toBe(MASK);
    expect(out.list).toEqual([MASK, 1, null, true]);
    expect((out.err as unknown as { message: string }).message).toBe(`fail ${MASK}`);
    expect(out.buf).toBe('[바이너리]');
    expect((out.cyc as { self: unknown }).self).toBeDefined();
    expect(out.known).toBe(`a ${MASK} b`);
    expect(JSON.stringify(out)).not.toContain(T.ghp);
  });

  it('너무 깊은 구조는 생략한다', () => {
    let deep: Record<string, unknown> = { v: 'x' };
    for (let i = 0; i < 30; i++) deep = { d: deep };
    expect(JSON.stringify(m.maskValue(deep))).toContain('[생략]');
  });
});

describe('스트림 마스커(청크 경계)', () => {
  const m = new Masker(['known-secret-value-1234']);

  function run(chunks: string[], opts?: Parameters<Masker['createStreamMasker']>[0]): string {
    const s = m.createStreamMasker(opts);
    return chunks.map((c) => s.write(c)).join('') + s.flush();
  }

  it('토큰이 청크 경계에 걸쳐도 가린다(모든 분할 위치)', () => {
    const text = `before ${T.ghp} after\nline2 ${T.xox}\nkn known-secret-value-1234 end\n`;
    const expected = `before ${MASK} after\nline2 ${MASK}\nkn ${MASK} end\n`;
    for (let i = 1; i < text.length; i++) {
      expect(run([text.slice(0, i), text.slice(i)])).toBe(expected);
    }
  });

  it('한 글자씩 들어와도 같은 결과를 낸다', () => {
    const text = `a ${T.bearer} b\n${T.ant}\n`;
    expect(run([...text])).toBe(`a ${MASK} b\n${MASK}\n`);
  });

  it('줄바꿈이 없는 마지막 줄은 flush에서 가린다', () => {
    expect(run([`tail ${T.ghp}`])).toBe(`tail ${MASK}`);
  });

  it('여러 줄 개인키 블록은 *** 1줄로 바꾸고 청크가 나뉘어도 새지 않는다', () => {
    const text = `start\n${PEM}\nend\n`;
    for (let i = 1; i < text.length; i++) {
      const out = run([text.slice(0, i), text.slice(i)]);
      expect(out).toBe(`start\n${MASK}\nend\n`);
    }
  });

  it('END 줄 뒤에 남은 글자도 마스킹해 이어 쓴다', () => {
    const s = m.createStreamMasker();
    const out =
      s.write('-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY----- tail ' + T.ghp + '\n') +
      s.flush();
    expect(out).toBe(`${MASK}\n tail ${MASK}\n`);
  });

  it('END가 끝내 없으면 flush까지 계속 버린다', () => {
    const s = m.createStreamMasker();
    let out = s.write('x -----BEGIN PRIVATE KEY-----\nabc\n');
    expect(s.inPrivateKeyBlock).toBe(true);
    out += s.write('def\n') + s.flush();
    expect(out).toBe(`x ${MASK}\n`);
    expect(s.inPrivateKeyBlock).toBe(false);
  });

  it('한 줄 안에 BEGIN~END가 모두 있으면 일반 줄로 처리한다', () => {
    expect(run([`${PEM.replaceAll('\n', '\\n')}\n`])).toBe(`${MASK}\n`);
  });

  it('CRLF를 보존한다', () => {
    expect(run([`a ${T.ghp}\r\nb\r\n`])).toBe(`a ${MASK}\r\nb\r\n`);
  });

  it('줄바꿈 없이 아주 긴 출력은 끝부분을 보류하며 먼저 내보내고, 경계의 토큰도 가린다', () => {
    const filler = 'x'.repeat(100);
    const text = filler + ` ${T.ghp} ` + filler;
    const out = run([text.slice(0, 120), text.slice(120)], { maxLineChars: 50, holdbackChars: 80 });
    expect(out).toBe(`${filler} ${MASK} ${filler}`);
  });

  it('개인키 블록 중 줄바꿈 없이 긴 출력은 보류 구간을 줄인다', () => {
    const s = m.createStreamMasker({ maxLineChars: 10 });
    let out = s.write('-----BEGIN PRIVATE KEY-----\n');
    out += s.write('y'.repeat(500));
    out += s.write('\n-----END PRIVATE KEY-----\nok\n') + s.flush();
    expect(out).toBe(`${MASK}\nok\n`);
  });

  it('줄 마스킹 중 오류가 나면 그 줄을 대체 문구로 바꾼다', () => {
    const bad = new Masker();
    bad.mask = () => {
      throw new Error('x');
    };
    const s = bad.createStreamMasker();
    expect(s.write('secret\nnext\n')).toBe(`${MASK_FAILED}\n${MASK_FAILED}\n`);
  });
});

describe('collectServerEnvSecrets', () => {
  it('server.env의 비밀 키만 모은다', () => {
    const got = collectServerEnvSecrets({
      SESSION_SECRET: 's'.repeat(44),
      VAPID_PRIVATE_KEY: 'vapid-private',
      SLACK_BOT_TOKEN: 'xoxb-token-value',
      PORT: 8720,
    });
    expect(got).toEqual(['s'.repeat(44), 'vapid-private', 'xoxb-token-value']);
  });
});

describe('AES-256-GCM(SEC-28)', () => {
  const key = Buffer.alloc(32, 7);
  const binding: SecretBinding = {
    id: 'S1',
    name: 'android_store_password',
    projectId: 'P1',
    keyVersion: 1,
  };

  it('암복호화 왕복과 형식(nonce 12바이트, 태그 16바이트)', () => {
    const enc = encryptSecret(key, binding, '비밀-pass');
    expect(enc.nonce).toHaveLength(12);
    expect(enc.ciphertext).toHaveLength(Buffer.byteLength('비밀-pass') + 16);
    expect(enc.keyVersion).toBe(1);
    expect(decryptSecretToString(key, binding, enc)).toBe('비밀-pass');
    expect(enc.ciphertext.includes(Buffer.from('비밀-pass'))).toBe(false);
  });

  it('저장마다 nonce가 달라 같은 평문도 다른 암호문이 된다', () => {
    const a = encryptSecret(key, binding, 'same');
    const b = encryptSecret(key, binding, 'same');
    expect(a.nonce.equals(b.nonce)).toBe(false);
    expect(a.ciphertext.equals(b.ciphertext)).toBe(false);
  });

  it('AAD는 id|name|project_id|key_version이고 전역은 빈 project_id', () => {
    expect(buildAad(binding).toString()).toBe('S1|android_store_password|P1|1');
    expect(buildAad({ ...binding, projectId: null }).toString()).toBe(
      'S1|android_store_password||1',
    );
  });

  it('다른 행의 암호문을 옮겨 넣으면 복호화에 실패한다', () => {
    const enc = encryptSecret(key, binding, 'x-secret');
    for (const other of [
      { ...binding, id: 'S2' },
      { ...binding, name: 'other' },
      { ...binding, projectId: 'P2' },
      { ...binding, projectId: null },
      { ...binding, keyVersion: 2 },
    ]) {
      expect(() => decryptSecret(key, other, enc)).toThrow(SecretCryptoError);
    }
  });

  it('변조·잘못된 키·짧은 입력은 같은 오류로 실패하고 평문을 담지 않는다', () => {
    const enc = encryptSecret(key, binding, 'top-secret');
    const tampered = Buffer.from(enc.ciphertext);
    tampered[0] = tampered[0]! ^ 1;
    expect(() => decryptSecret(key, binding, { ...enc, ciphertext: tampered })).toThrow(
      '복호화할 수 없습니다',
    );
    expect(() => decryptSecret(Buffer.alloc(32, 8), binding, enc)).toThrow(SecretCryptoError);
    expect(() => decryptSecret(key, binding, { ...enc, ciphertext: Buffer.alloc(5) })).toThrow(
      SecretCryptoError,
    );
    expect(() => decryptSecret(key, binding, { ...enc, nonce: Buffer.alloc(3) })).toThrow(
      SecretCryptoError,
    );
    try {
      decryptSecret(key, binding, { ...enc, ciphertext: tampered });
    } catch (e) {
      expect((e as Error).message).not.toContain('top-secret');
    }
  });

  it('키 길이가 32바이트가 아니면 거부한다', () => {
    expect(() => encryptSecret(Buffer.alloc(16), binding, 'x')).toThrow('32바이트');
    expect(() =>
      decryptSecret(Buffer.alloc(16), binding, encryptSecret(key, binding, 'x')),
    ).toThrow('32바이트');
  });

  it('Buffer 평문과 잘못된 길이의 난수 공급을 처리한다', () => {
    const enc = encryptSecret(key, binding, Buffer.from([1, 2, 3]));
    expect([...decryptSecret(key, binding, enc)]).toEqual([1, 2, 3]);
    expect(() => encryptSecret(key, binding, 'x', () => Buffer.alloc(4))).toThrow('nonce');
  });

  it('rotate-key: 새 키·새 key_version으로 다시 암호화한다', () => {
    const newKey = Buffer.alloc(32, 9);
    const enc = encryptSecret(key, binding, 'rotate-me');
    const re = reencryptSecret(key, newKey, binding, enc, 2);
    expect(re.keyVersion).toBe(2);
    expect(decryptSecretToString(newKey, { ...binding, keyVersion: 2 }, re)).toBe('rotate-me');
    expect(() => decryptSecret(key, { ...binding, keyVersion: 2 }, re)).toThrow(SecretCryptoError);
    expect(() => reencryptSecret(newKey, key, binding, enc, 2)).toThrow(SecretCryptoError);
  });
});

describe('master.key와 권한 검사(SEC-29)', () => {
  it('generate → load 왕복, 파일 600·폴더 700, 이미 있으면 덮어쓰지 않는다', () => {
    const dir = path.join(tmp(), 'devserver');
    const file = path.join(dir, 'master.key');
    const key = generateMasterKey(file);
    expect(key).toHaveLength(32);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
    expect(loadMasterKey(file).equals(key)).toBe(true);
    expect(() => generateMasterKey(file)).toThrow(MasterKeyError);
    expect(loadMasterKey(file).equals(key)).toBe(true);
  });

  it('master.key를 644로 바꾸면 읽지 않고 거부한다', () => {
    const dir = tmp();
    const file = path.join(dir, 'master.key');
    generateMasterKey(file);
    for (const mode of [0o644, 0o640, 0o660, 0o700]) {
      fs.chmodSync(file, mode);
      expect(() => loadMasterKey(file)).toThrow(SecretPermissionError);
    }
    fs.chmodSync(file, 0o600);
    expect(loadMasterKey(file)).toHaveLength(32);
  });

  it('폴더가 700보다 넓어도 거부한다', () => {
    const dir = tmp();
    const file = path.join(dir, 'master.key');
    generateMasterKey(file);
    fs.chmodSync(dir, 0o750);
    expect(() => loadMasterKey(file)).toThrow(/700/);
    fs.chmodSync(dir, 0o700);
  });

  it('없거나 길이가 틀리면 MasterKeyError', () => {
    const dir = tmp();
    expect(() => loadMasterKey(path.join(dir, 'none.key'))).toThrow(MasterKeyError);
    const f = path.join(dir, 'short.key');
    fs.writeFileSync(f, Buffer.alloc(10), { mode: 0o600 });
    expect(() => loadMasterKey(f)).toThrow('32바이트');
  });

  it('오류 문구에 키 내용을 담지 않는다', () => {
    const dir = tmp();
    const file = path.join(dir, 'master.key');
    const key = generateMasterKey(file);
    fs.chmodSync(file, 0o644);
    try {
      loadMasterKey(file);
    } catch (e) {
      expect((e as Error).message).not.toContain(key.toString('base64'));
      expect((e as Error).message).not.toContain(key.toString('latin1'));
    }
  });

  function setupConfig() {
    const home = tmp();
    const cfg = path.join(home, '.config', 'devserver');
    fs.mkdirSync(path.join(cfg, 'keys', 'shop'), { recursive: true });
    for (const d of [
      path.join(home, '.config'),
      cfg,
      path.join(cfg, 'keys'),
      path.join(cfg, 'keys', 'shop'),
    ]) {
      fs.chmodSync(d, 0o700);
    }
    for (const f of [
      'server.env',
      'master.key',
      'claude.env',
      path.join('keys', 'shop', 'upload.jks'),
    ]) {
      fs.writeFileSync(path.join(cfg, f), 'x', { mode: 0o600 });
    }
    return { home, cfg };
  }

  it('모두 올바르면 오류·경고가 없다', () => {
    const { home, cfg } = setupConfig();
    expect(inspectSecretPermissions({ homeDir: home, configDir: cfg })).toEqual({
      errors: [],
      warnings: [],
    });
    expect(assertSecretPermissions({ homeDir: home })).toEqual([]);
  });

  it('server.env·claude.env·keys/ 아래가 넓으면 기동 거부(모든 위반을 모아서 알림)', () => {
    const { home, cfg } = setupConfig();
    fs.chmodSync(path.join(cfg, 'server.env'), 0o644);
    fs.chmodSync(path.join(cfg, 'claude.env'), 0o660);
    fs.chmodSync(path.join(cfg, 'keys', 'shop', 'upload.jks'), 0o604);
    fs.chmodSync(path.join(cfg, 'keys', 'shop'), 0o755);
    fs.chmodSync(cfg, 0o755);
    const r = inspectSecretPermissions({ homeDir: home });
    expect(r.errors).toHaveLength(5);
    try {
      assertSecretPermissions({ homeDir: home });
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(SecretPermissionError);
      expect((e as SecretPermissionError).issues).toHaveLength(5);
    }
  });

  it('~/.ssh·~/.config/gh·~/.claude가 넓으면 경고만 한다', () => {
    const { home } = setupConfig();
    for (const rel of ['.ssh', '.claude', path.join('.config', 'gh')]) {
      fs.mkdirSync(path.join(home, rel), { recursive: true });
      fs.chmodSync(path.join(home, rel), 0o755);
    }
    const warnings = assertSecretPermissions({ homeDir: home });
    expect(warnings).toHaveLength(3);
    fs.chmodSync(path.join(home, '.ssh'), 0o700);
    expect(assertSecretPermissions({ homeDir: home })).toHaveLength(2);
  });

  it('설정 폴더가 없으면 건너뛰고, 일반 파일이 아닌 대상은 위반이다', () => {
    const home = tmp();
    expect(inspectSecretPermissions({ homeDir: home })).toEqual({ errors: [], warnings: [] });
    const cfg = path.join(home, '.config', 'devserver');
    fs.mkdirSync(path.join(cfg, 'server.env'), { recursive: true });
    fs.chmodSync(cfg, 0o700);
    expect(inspectSecretPermissions({ homeDir: home }).errors[0]).toContain('일반 파일');
    // 파일이 있어야 할 자리에 폴더 검사
    const f = path.join(home, 'afile');
    fs.writeFileSync(f, 'x', { mode: 0o600 });
    fs.mkdirSync(path.join(cfg, 'keys'), { recursive: true });
    fs.writeFileSync(path.join(cfg, 'keys', 'f'), 'x', { mode: 0o600 });
    fs.chmodSync(path.join(cfg, 'keys'), 0o700);
  });
});
