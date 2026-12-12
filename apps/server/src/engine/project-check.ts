import fs from 'node:fs';
import path from 'node:path';
import type { GitCli } from '../adapters/git/index.js';
import type { LockProbe } from '../adapters/process/flock.js';
import { realPathLoose } from '../config/server-env.js';
import { SCRIPT_LOCK_RELPATHS } from './script-lock.js';
import { dirtyFiles } from './git/util.js';

// 03 FR-PRJ-14: 폴더 점검. 폴더 존재, Git 저장소, 기본 브랜치, origin, 미커밋 파일 수, 기존 스크립트 락.
// 읽기 전용이다(폴더에 파일을 만들거나 바꾸지 않는다).

export interface ProjectCheckResult {
  folderExists: boolean;
  isGitRepo: boolean;
  defaultBranch: string | null;
  origin: string | null;
  uncommittedCount: number;
  scriptLocked: boolean;
  /** 폴더·저장소가 있어 작업을 배정할 수 있는가 */
  ok: boolean;
  warnings: string[];
}

export interface ProjectCheckDeps {
  git: GitCli;
  lockProbe: LockProbe;
}

export async function checkProjectFolder(
  deps: ProjectCheckDeps,
  folderPath: string,
): Promise<ProjectCheckResult> {
  const r: ProjectCheckResult = {
    folderExists: false,
    isGitRepo: false,
    defaultBranch: null,
    origin: null,
    uncommittedCount: 0,
    scriptLocked: false,
    ok: false,
    warnings: [],
  };
  let isDir = false;
  try {
    isDir = fs.statSync(folderPath).isDirectory();
  } catch {
    isDir = false;
  }
  r.folderExists = isDir;
  if (!isDir) {
    r.warnings.push('프로젝트 폴더가 없습니다. 작업을 배정하지 않습니다.');
    return r;
  }

  r.scriptLocked = SCRIPT_LOCK_RELPATHS.some(
    (rel) => deps.lockProbe.probe(path.join(folderPath, rel)) === 'busy',
  );
  if (r.scriptLocked) r.warnings.push('기존 스크립트가 이 폴더의 락을 잡고 있습니다.');

  const top = await deps.git.run(folderPath, ['rev-parse', '--show-toplevel'], {
    allowFailure: true,
  });
  // 폴더 자체가 저장소 루트여야 한다(상위 저장소의 하위 폴더는 프로젝트 저장소가 아니다).
  r.isGitRepo = top.code === 0 && realPathLoose(top.stdout.trim()) === realPathLoose(folderPath);
  if (!r.isGitRepo) {
    r.warnings.push('Git 저장소가 아닙니다. 작업을 배정하지 않습니다.');
    return r;
  }

  const head = await deps.git.run(folderPath, ['symbolic-ref', '--quiet', '--short', 'HEAD'], {
    allowFailure: true,
  });
  r.defaultBranch = head.code === 0 && head.stdout.trim() !== '' ? head.stdout.trim() : null;
  const origin = await deps.git.run(folderPath, ['remote', 'get-url', 'origin'], {
    allowFailure: true,
  });
  r.origin = origin.code === 0 && origin.stdout.trim() !== '' ? origin.stdout.trim() : null;
  if (r.origin === null) r.warnings.push('원격 미연결');
  try {
    r.uncommittedCount = (await dirtyFiles(deps.git, folderPath)).length;
  } catch {
    r.uncommittedCount = 0;
  }
  r.ok = true;
  return r;
}
