import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { getTestRoot } from './test-root.js';

// 17 3.1절: origin은 /tmp의 bare 저장소. push 거부는 bare의 pre-receive hook으로 주입한다.

const GIT_ID = ['-c', 'user.name=devserver-test', '-c', 'user.email=test@example.invalid'];

export function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

let seq = 0;

/** 시험 루트 아래에 bare origin을 만든다. `seed`면 main에 첫 커밋을 넣는다. */
export function createBareOrigin(
  opts: { name?: string; parent?: string; seed?: boolean } = {},
): string {
  const parent = opts.parent ?? path.join(getTestRoot().root, 'origins');
  mkdirSync(parent, { recursive: true });
  const bare = path.join(parent, `${opts.name ?? `origin-${++seq}`}.git`);
  git(parent, 'init', '--bare', '-q', '-b', 'main', bare);
  if (opts.seed ?? true) {
    const work = path.join(parent, `seed-${path.basename(bare, '.git')}`);
    git(parent, 'clone', '-q', bare, work);
    writeFileSync(path.join(work, 'README.md'), '# seed\n');
    git(work, 'add', '-A');
    git(work, ...GIT_ID, 'commit', '-q', '-m', 'chore: seed');
    git(work, 'push', '-q', 'origin', 'HEAD:main');
    rmSync(work, { recursive: true, force: true });
  }
  return bare;
}

/** bare 저장소를 작업 복제본으로 복제한다. */
export function cloneOrigin(bare: string, dest: string): string {
  mkdirSync(path.dirname(dest), { recursive: true });
  git(path.dirname(dest), 'clone', '-q', bare, dest);
  return dest;
}

/** pre-receive hook으로 모든 push를 거부한다(메시지는 push 출력의 remote 줄로 보인다). */
export function rejectPushes(bare: string, message = 'push rejected by test hook'): void {
  const hook = path.join(bare, 'hooks', 'pre-receive');
  mkdirSync(path.dirname(hook), { recursive: true });
  writeFileSync(hook, `#!/bin/sh\necho ${JSON.stringify(message)} >&2\nexit 1\n`);
  chmodSync(hook, 0o755);
}

/** 주입한 push 거부를 해제한다. */
export function allowPushes(bare: string): void {
  rmSync(path.join(bare, 'hooks', 'pre-receive'), { force: true });
}
