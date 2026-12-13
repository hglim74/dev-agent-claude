import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { defaultConfigDir } from '../server-env.js';
import { KEY_BYTES } from './crypto.js';
import { dirModeIssue, fileModeIssue, SecretPermissionError } from './permissions.js';

// SEC-28·29·30: `master.key`는 32바이트 난수(원시 바이트), 폴더 700·파일 600, DB 백업과 분리 보관.

export class MasterKeyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MasterKeyError';
  }
}

export function defaultMasterKeyPath(homeDir?: string): string {
  return path.join(defaultConfigDir(homeDir), 'master.key');
}

/** 권한(폴더 700·파일 600)과 길이를 검사하고 키를 읽는다. 권한이 넓으면 SecretPermissionError. */
export function loadMasterKey(file: string = defaultMasterKeyPath()): Buffer {
  if (!fs.existsSync(file)) {
    throw new MasterKeyError(`master.key가 없습니다: ${file} (devserver init으로 생성)`);
  }
  const issues = [dirModeIssue(path.dirname(file)), fileModeIssue(file)].filter(
    (v): v is string => v !== null,
  );
  if (issues.length > 0) throw new SecretPermissionError(issues);
  const key = fs.readFileSync(file);
  if (key.length !== KEY_BYTES) {
    throw new MasterKeyError(
      `master.key는 ${KEY_BYTES}바이트여야 합니다(현재 ${key.length}바이트)`,
    );
  }
  return key;
}

/** `devserver init`용: 새 키를 만든다. 이미 있으면 덮어쓰지 않고 실패한다. */
export function generateMasterKey(
  file: string = defaultMasterKeyPath(),
  rng: (size: number) => Buffer = randomBytes,
): Buffer {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const key = rng(KEY_BYTES);
  try {
    fs.writeFileSync(file, key, { flag: 'wx', mode: 0o600 });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new MasterKeyError(`master.key가 이미 있습니다: ${file}`);
    }
    throw e;
  }
  fs.chmodSync(file, 0o600);
  return key;
}
