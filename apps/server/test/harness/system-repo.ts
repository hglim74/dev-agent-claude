import { execFileSync } from 'node:child_process';
import { mkdirSync, realpathSync } from 'node:fs';
import path from 'node:path';

// NB-7: SYSTEM_REPO_PATH는 /tmp 아래 임시 Git 저장소. 운영 저장소·실행본과 같거나 그 안이면 중단한다.

export function isSameOrInside(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function real(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

export function assertNotOperational(repoPath: string, forbidden: string[]): void {
  const candidate = real(repoPath);
  for (const f of forbidden) {
    if (isSameOrInside(real(f), candidate) || isSameOrInside(candidate, real(f))) {
      throw new Error(
        `[NB-7] SYSTEM_REPO_PATH가 운영 저장소·실행본과 겹칩니다: ${candidate} ~ ${f}`,
      );
    }
  }
}

export function createTempSystemRepo(testRoot: string, forbidden: string[]): string {
  const repo = path.join(testRoot, 'system-repo');
  mkdirSync(repo, { recursive: true });
  assertNotOperational(repo, forbidden);
  const git = (...args: string[]): void => {
    execFileSync('git', ['-C', repo, ...args], { stdio: 'ignore' });
  };
  git('init', '-q', '-b', 'main');
  git(
    '-c',
    'user.name=devserver-test',
    '-c',
    'user.email=test@example.invalid',
    'commit',
    '-q',
    '--allow-empty',
    '-m',
    'init',
  );
  return repo;
}
