import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';

// NB-5: fs의 삭제·이동 계열을 감싸, 대상 realpath가 시험 루트 밖이면 즉시 예외를 던진다.

const MARK = Symbol.for('devserver.test.fsGuard');

/** 존재하는 가장 가까운 상위의 realpath에 나머지를 붙인다. 마지막 요소는 따라가지 않는다(심볼릭 링크 자체가 대상). */
export function resolveReal(target: string): string {
  const abs = path.resolve(target);
  const parent = path.dirname(abs);
  const base = path.basename(abs);
  let existing = parent;
  const rest: string[] = [];
  for (;;) {
    try {
      existing = fs.realpathSync(existing);
      break;
    } catch {
      rest.unshift(path.basename(existing));
      const up = path.dirname(existing);
      if (up === existing) break;
      existing = up;
    }
  }
  return path.join(existing, ...rest, base);
}

export function assertInsideTestRoot(testRoot: string, target: unknown, fn: string): void {
  let p: string;
  if (typeof target === 'string') p = target;
  else if (target instanceof URL) p = target.pathname;
  else if (Buffer.isBuffer(target)) p = target.toString();
  else throw new Error(`[NB-5] ${fn}: 경로를 확인할 수 없습니다.`);
  const real = resolveReal(p);
  const root = fs.realpathSync(testRoot);
  if (real !== root && !real.startsWith(root + path.sep)) {
    throw new Error(`[NB-5] ${fn}: 시험 루트(${root}) 밖 경로는 삭제·이동할 수 없습니다: ${real}`);
  }
}

// [함수 이름, 검사할 인자 개수]
const GUARDED: Array<[string, number]> = [
  ['rm', 1],
  ['rmdir', 1],
  ['unlink', 1],
  ['rename', 2],
  ['truncate', 1],
];

type AnyFn = (...a: unknown[]) => unknown;

export function installFsGuard(testRoot: string): void {
  const store = fs as unknown as Record<string | symbol, unknown>;
  if (store[MARK]) return;
  const promises = fs.promises as unknown as Record<string, AnyFn>;
  const callbacks = fs as unknown as Record<string, AnyFn>;

  for (const [name, count] of GUARDED) {
    const check = (args: unknown[]): void => {
      for (let i = 0; i < count; i++) assertInsideTestRoot(testRoot, args[i], name);
    };
    for (const variant of [name, name + 'Sync']) {
      const orig = callbacks[variant];
      if (!orig) continue;
      callbacks[variant] = function (this: unknown, ...args: unknown[]) {
        check(args);
        return orig.apply(this, args);
      };
    }
    const origP = promises[name];
    if (origP) {
      promises[name] = function (this: unknown, ...args: unknown[]) {
        try {
          check(args);
        } catch (e) {
          return Promise.reject(e);
        }
        return origP.apply(this, args);
      };
    }
  }
  store[MARK] = true;
  syncBuiltinESMExports();
}
