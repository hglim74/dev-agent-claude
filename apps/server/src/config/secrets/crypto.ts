import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

// SEC-28: DB 저장 비밀값은 AES-256-GCM. 마스터 키 32바이트, nonce는 저장마다 12바이트 난수,
// 추가 인증 데이터(AAD)는 `id|name|project_id|key_version`, 인증 태그는 `ciphertext` 끝에 붙인다.

export const KEY_BYTES = 32;
export const NONCE_BYTES = 12;
export const TAG_BYTES = 16;

export class SecretCryptoError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SecretCryptoError';
  }
}

/** `secret_refs` 행에서 암호문을 그 행에 묶는 값 */
export interface SecretBinding {
  id: string;
  name: string;
  /** NULL = 전역 */
  projectId: string | null;
  keyVersion: number;
}

export interface EncryptedSecret {
  /** 암호문 + 인증 태그(16바이트) */
  ciphertext: Buffer;
  nonce: Buffer;
  keyVersion: number;
}

export type RandomBytes = (size: number) => Buffer;

export function buildAad(b: SecretBinding): Buffer {
  return Buffer.from([b.id, b.name, b.projectId ?? '', String(b.keyVersion)].join('|'), 'utf8');
}

function assertKey(key: Buffer): void {
  if (key.length !== KEY_BYTES) {
    throw new SecretCryptoError(
      `마스터 키는 ${KEY_BYTES}바이트여야 합니다(현재 ${key.length}바이트)`,
    );
  }
}

export function encryptSecret(
  key: Buffer,
  binding: SecretBinding,
  plaintext: string | Buffer,
  rng: RandomBytes = randomBytes,
): EncryptedSecret {
  assertKey(key);
  const nonce = rng(NONCE_BYTES);
  if (nonce.length !== NONCE_BYTES) throw new SecretCryptoError('nonce 길이가 올바르지 않습니다');
  const cipher = createCipheriv('aes-256-gcm', key, nonce, { authTagLength: TAG_BYTES });
  cipher.setAAD(buildAad(binding));
  const data = typeof plaintext === 'string' ? Buffer.from(plaintext, 'utf8') : plaintext;
  const body = Buffer.concat([cipher.update(data), cipher.final()]);
  return {
    ciphertext: Buffer.concat([body, cipher.getAuthTag()]),
    nonce,
    keyVersion: binding.keyVersion,
  };
}

/** 다른 행·다른 키·변조된 암호문은 모두 같은 오류로 실패한다(원인·평문을 담지 않음). */
export function decryptSecret(
  key: Buffer,
  binding: SecretBinding,
  enc: Pick<EncryptedSecret, 'ciphertext' | 'nonce'>,
): Buffer {
  assertKey(key);
  if (enc.nonce.length !== NONCE_BYTES || enc.ciphertext.length < TAG_BYTES) {
    throw new SecretCryptoError('비밀값을 복호화할 수 없습니다');
  }
  try {
    const tag = enc.ciphertext.subarray(enc.ciphertext.length - TAG_BYTES);
    const body = enc.ciphertext.subarray(0, enc.ciphertext.length - TAG_BYTES);
    const decipher = createDecipheriv('aes-256-gcm', key, enc.nonce, { authTagLength: TAG_BYTES });
    decipher.setAAD(buildAad(binding));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(body), decipher.final()]);
  } catch {
    throw new SecretCryptoError('비밀값을 복호화할 수 없습니다');
  }
}

export function decryptSecretToString(
  key: Buffer,
  binding: SecretBinding,
  enc: Pick<EncryptedSecret, 'ciphertext' | 'nonce'>,
): string {
  return decryptSecret(key, binding, enc).toString('utf8');
}

/** `devserver admin rotate-key`용: 이전 키로 풀어 새 키·새 `key_version`·새 nonce로 다시 암호화한다. */
export function reencryptSecret(
  oldKey: Buffer,
  newKey: Buffer,
  binding: SecretBinding,
  enc: Pick<EncryptedSecret, 'ciphertext' | 'nonce'>,
  newKeyVersion: number,
  rng: RandomBytes = randomBytes,
): EncryptedSecret {
  const plain = decryptSecret(oldKey, binding, enc);
  try {
    return encryptSecret(newKey, { ...binding, keyVersion: newKeyVersion }, plain, rng);
  } finally {
    plain.fill(0);
  }
}
