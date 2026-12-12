import { describe, expect, it } from 'vitest';
import { csrfTokenFor, verifyCsrf } from '../security/csrf.js';
import { clearCookie, parseCookies, serializeCookie } from './cookies.js';
import { hashPassword, isCommonPassword, passwordWeakness, verifyPassword } from './password.js';
import {
  base32Decode,
  base32Encode,
  generateTotpSecret,
  hotp,
  matchTotp,
  otpauthUri,
  totpCode,
} from './totp.js';

describe('TOTP(RFC 6238)', () => {
  const secret = base32Encode(Buffer.from('12345678901234567890'));

  it('RFC 6238 부록 B의 SHA1 시험 벡터(8자리)와 6자리 절단이 맞는다', () => {
    const key = Buffer.from('12345678901234567890');
    expect(hotp(key, Math.floor(59 / 30), 8)).toBe('94287082');
    expect(hotp(key, Math.floor(1111111109 / 30), 8)).toBe('07081804');
    expect(totpCode(secret, 59_000)).toBe('287082');
  });

  it('base32는 왕복하고 잘못된 문자는 거부한다', () => {
    const s = generateTotpSecret();
    expect(base32Encode(base32Decode(s))).toBe(s);
    expect(base32Decode('mfrg gzdf=').toString()).toBe('abcde');
    expect(base32Encode(Buffer.from('a'))).toBe('ME');
    expect(base32Decode('ME').toString()).toBe('a');
    expect(() => base32Decode('!!')).toThrow();
  });

  it('앞뒤 1구간만 허용하고 이미 쓴 구간 이하는 거부한다', () => {
    const now = 1_000_000_000_000;
    const step = Math.floor(now / 30_000);
    const code = (d: number): string => hotp(base32Decode(secret), step + d);
    expect(matchTotp(secret, code(0), now, null)).toBe(step);
    expect(matchTotp(secret, code(-1), now, null)).toBe(step - 1);
    expect(matchTotp(secret, code(1), now, null)).toBe(step + 1);
    expect(matchTotp(secret, code(2), now, null)).toBeNull();
    expect(matchTotp(secret, code(-2), now, null)).toBeNull();
    expect(matchTotp(secret, code(0), now, step)).toBeNull();
    expect(matchTotp(secret, code(0), now, step - 1)).toBe(step);
    expect(matchTotp(secret, '12345', now, null)).toBeNull();
    expect(matchTotp(secret, 'abcdef', now, null)).toBeNull();
  });

  it('otpauth URI에 비밀키·발급자·주기가 들어간다', () => {
    const u = otpauthUri('ABC', 'a b');
    expect(u).toContain('otpauth://totp/devserver:a%20b?secret=ABC');
    expect(u).toContain('period=30');
    expect(u).toContain('digits=6');
  });
});

describe('암호 정책(SEC-1)', () => {
  it('12~128자, 흔한 암호·사용자 이름 포함·같은 문자 반복을 거부한다', () => {
    expect(passwordWeakness('short', 'admin')).toMatch(/12~128/);
    expect(passwordWeakness('x'.repeat(129), 'admin')).toMatch(/12~128/);
    expect(passwordWeakness('Password1234', 'admin')).toMatch(/흔히/);
    expect(isCommonPassword('QWERTYUIOP12')).toBe(true);
    expect(passwordWeakness('my-ADMIN-secret-9', 'admin')).toMatch(/사용자 이름/);
    expect(passwordWeakness('aaaaaaaaaaaaaa', 'admin')).toMatch(/반복/);
    expect(passwordWeakness('correct-horse-staple-9', 'admin')).toBeNull();
    expect(passwordWeakness('correct-horse-staple-9', '')).toBeNull();
  });

  it('Argon2id(m=19456,t=2,p=1)로 저장하고 검증한다', async () => {
    const h = await hashPassword('correct-horse-staple-9');
    expect(h).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
    expect(await verifyPassword(h, 'correct-horse-staple-9')).toBe(true);
    expect(await verifyPassword(h, 'wrong')).toBe(false);
    expect(await verifyPassword('not-a-hash', 'x')).toBe(false);
  });
});

describe('쿠키·CSRF 토큰', () => {
  it('쿠키 헤더를 파싱하고 __Host- 속성으로 직렬화한다', () => {
    expect(parseCookies(undefined)).toEqual({});
    expect(parseCookies('a=1; b=2; bad; =x; a=3')).toEqual({ a: '1', b: '2' });
    const c = serializeCookie('__Host-ds_session', 'tok', 100.9);
    expect(c).toBe('__Host-ds_session=tok; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=100');
    expect(clearCookie('x')).toContain('Max-Age=0');
    expect(serializeCookie('x', 'v', -5)).toContain('Max-Age=0');
  });

  it('CSRF 토큰은 세션·키에 묶인다', () => {
    const key = Buffer.alloc(32, 1);
    const t = csrfTokenFor(key, 's1');
    expect(verifyCsrf(key, 's1', t)).toBe(true);
    expect(verifyCsrf(key, 's2', t)).toBe(false);
    expect(verifyCsrf(Buffer.alloc(32, 2), 's1', t)).toBe(false);
    expect(verifyCsrf(key, 's1', undefined)).toBe(false);
    expect(verifyCsrf(key, 's1', '')).toBe(false);
    expect(verifyCsrf(key, 's1', `${t}x`)).toBe(false);
  });
});
