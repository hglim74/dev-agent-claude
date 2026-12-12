import { accessSync, constants, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isSameOrInside } from './system-repo.js';

// NB-3: PATH에서 찾은 claude·gh(·systemctl, NB-8)가 test/fakes/bin/이 아니면 시험을 중단한다.

export const FAKE_BIN_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../fakes/bin',
);
export const GUARDED_COMMANDS = ['claude', 'gh', 'systemctl'] as const;

export function whichInPath(cmd: string, envPath: string | undefined): string | null {
  for (const dir of (envPath ?? '').split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, cmd);
    try {
      accessSync(candidate, constants.X_OK);
      return realpathSync(candidate);
    } catch {
      // 다음 후보
    }
  }
  return null;
}

/** 가짜 실행 파일 폴더를 PATH 맨 앞에 둔다. */
export function prependFakeBin(env: NodeJS.ProcessEnv): void {
  const rest = (env.PATH ?? '').split(path.delimiter).filter((d) => d && d !== FAKE_BIN_DIR);
  env.PATH = [FAKE_BIN_DIR, ...rest].join(path.delimiter);
}

export function assertFakeBinaries(env: NodeJS.ProcessEnv): void {
  const fakeReal = realpathSync(FAKE_BIN_DIR);
  for (const cmd of GUARDED_COMMANDS) {
    const found = whichInPath(cmd, env.PATH);
    if (!found || !isSameOrInside(fakeReal, found)) {
      throw new Error(`[NB-3] PATH의 '${cmd}'가 test/fakes/bin/이 아닙니다: ${found ?? '(없음)'}`);
    }
  }
}
