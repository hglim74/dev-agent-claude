import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const KEY = Symbol.for('devserver.test.root');

interface RootState {
  root: string;
  realHome: string;
}

/** 워커당 한 번 `/tmp/devserver-test-<난수>/`를 만든다. */
export function getTestRoot(): RootState {
  const g = globalThis as unknown as Record<symbol, RootState | undefined>;
  let st = g[KEY];
  if (!st) {
    const realHome = os.homedir();
    const root = fs.realpathSync(
      fs.mkdtempSync(path.join(fs.realpathSync('/tmp'), 'devserver-test-')),
    );
    st = { root, realHome };
    g[KEY] = st;
  }
  return st;
}

/** 시험 파일 종료 시 시험 루트를 지운다(가드 설치 전 원본 rmSync 사용). */
export function disposeTestRoot(rmSync: typeof fs.rmSync): void {
  const g = globalThis as unknown as Record<symbol, RootState | undefined>;
  const st = g[KEY];
  if (!st) return;
  delete g[KEY];
  rmSync(st.root, { recursive: true, force: true });
}
