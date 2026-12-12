import { hash, verify } from '@node-rs/argon2';

// SEC-1: Argon2id(메모리 19MiB, 반복 2, 병렬 1). 암호는 12~128자, 흔한 암호·username 포함 값 거부.

const ARGON2ID = 2; // @node-rs/argon2의 Algorithm.Argon2id
const OPTIONS = { algorithm: ARGON2ID, memoryCost: 19456, timeCost: 2, parallelism: 1 } as const;

export const PASSWORD_MIN = 12;
export const PASSWORD_MAX = 128;

// 서버에 내장한 흔한 암호 목록(12자 이상만 의미가 있다). 소문자로 비교한다.
const COMMON_PASSWORDS: ReadonlySet<string> = new Set([
  'password1234',
  'password12345',
  'password123456',
  'passw0rd1234',
  '123456789012',
  '1234567890123',
  '12345678901234',
  '111111111111',
  '000000000000',
  '123123123123',
  'qwertyuiop12',
  'qwertyuiopas',
  'qwertyuiop123',
  'qwerty123456',
  'qwertyuiop[]',
  'asdfghjkl123',
  'asdfghjklqwe',
  'zxcvbnm12345',
  '1q2w3e4r5t6y',
  '1qaz2wsx3edc',
  '1q2w3e4r5t6y7u',
  'abcdefghijkl',
  'abcd12345678',
  'iloveyou1234',
  'iloveyou12345',
  'letmein12345',
  'letmein123456',
  'welcome12345',
  'welcome123456',
  'administrator',
  'admin1234567',
  'admin12345678',
  'adminadmin12',
  'changeme1234',
  'changeme12345',
  'trustno1trustno1',
  'monkey123456',
  'dragon123456',
  'football1234',
  'baseball1234',
  'princess1234',
  'sunshine1234',
  'superman1234',
  'master123456',
  'login1234567',
  'passwordpassword',
  'correcthorsebatterystaple',
]);

export function isCommonPassword(pw: string): boolean {
  return COMMON_PASSWORDS.has(pw.toLowerCase());
}

/** 약한 이유(한국어)를 돌려 준다. 통과하면 null. */
export function passwordWeakness(pw: string, username: string): string | null {
  if (pw.length < PASSWORD_MIN || pw.length > PASSWORD_MAX) {
    return `암호는 ${PASSWORD_MIN}~${PASSWORD_MAX}자여야 합니다.`;
  }
  if (isCommonPassword(pw)) return '흔히 쓰는 암호는 사용할 수 없습니다.';
  if (username !== '' && pw.toLowerCase().includes(username.toLowerCase())) {
    return '암호에 사용자 이름을 포함할 수 없습니다.';
  }
  if (/^(.)\1+$/.test(pw)) return '같은 문자만 반복한 암호는 사용할 수 없습니다.';
  return null;
}

export function hashPassword(pw: string): Promise<string> {
  return hash(pw, OPTIONS);
}

export async function verifyPassword(encoded: string, pw: string): Promise<boolean> {
  try {
    return await verify(encoded, pw);
  } catch {
    return false;
  }
}
