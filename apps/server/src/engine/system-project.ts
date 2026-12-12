import type { GitCli } from '../adapters/git/index.js';
import type { LockProbe } from '../adapters/process/flock.js';
import { isInside, realPathLoose } from '../config/server-env.js';
import {
  createNotification,
  createProject,
  findProjectByFolder,
  findProjectBySlug,
  getSetting,
  getSystemProject,
  listProjects,
  markProjectSystem,
  saveProjectCheck,
  setSetting,
  type ProjectRow,
  type RepoDeps,
} from '../db/repos/index.js';
import { checkProjectFolder, type ProjectCheckResult } from './project-check.js';

// 03 8절(FR-PRJ-16~19): 이 서비스의 소스 저장소를 기본(시스템) 프로젝트로 등록한다.
// 등록은 대상 폴더에 파일을 쓰거나 commit하지 않는다(8.1절). 여러 번 기동해도 1개다.

export const SYSTEM_PROJECT_SLUG = 'dev-agent-claude';
export const SYSTEM_PROJECT_PREFIX = 'DEV';
export const SYSTEM_PROJECT_NAME = 'dev-agent-claude';

/** 03 8.2절 "고정" 설정 값. 이 키의 변경 요청은 `409 system_project`다. */
export const SYSTEM_LOCKED_SETTINGS: Readonly<Record<string, unknown>> = {
  'git.defaultBranch': 'main',
  'git.mergeMode': 'direct',
  exclusiveTests: true,
  'deploy.target': 'none',
};
export const SYSTEM_LOCKED_PREFIXES = ['deploy.'] as const;

/** 03 8.2절 "변경 가능(재인증)" 키. 명령 4개는 서버를 재시작·중지하는 명령을 거부한다(15 10절). */
export const SYSTEM_REAUTH_KEYS = [
  'setupCommand',
  'verifyCommand',
  'testCommand',
  'buildCommand',
  'commandTimeoutMinutes',
  'worktreeCopyFiles',
] as const;

export function isSystemLockedSetting(key: string): boolean {
  return key in SYSTEM_LOCKED_SETTINGS || SYSTEM_LOCKED_PREFIXES.some((p) => key.startsWith(p));
}

/** 서버를 재시작·중지하는 명령인가(`systemctl … devserver` 등) */
export function isServerControlCommand(cmd: string): boolean {
  return (
    /\bsystemctl\b[^\n;&|]*\bdevserver\b/.test(cmd) ||
    /\bsystemctl\b[^\n;&|]*\bdev-?server\.service\b/.test(cmd)
  );
}

export type SystemProjectOutcome =
  'exists' | 'registered' | 'registered_setup' | 'promoted' | 'conflict' | 'release_dir';

export interface SystemProjectDeps {
  repo: RepoDeps;
  git: GitCli;
  lockProbe: LockProbe;
  /** `SYSTEM_REPO_PATH` */
  systemRepoPath: string;
  /** 실행본 폴더(`~/apps/devserver/`). 저장소가 이 폴더를 포함하거나 그 안이면 등록하지 않는다(SEC-24). */
  releaseDir: string;
}

export interface SystemProjectResult {
  outcome: SystemProjectOutcome;
  project: ProjectRow | null;
  check: ProjectCheckResult | null;
}

/** 03 8.2절: 고정 값과 명령 초기값을 프로젝트 계층에 심는다(이미 값이 있으면 건드리지 않는다). */
export const SYSTEM_COMMAND_DEFAULTS: Readonly<Record<string, string>> = {
  setupCommand: 'npm ci',
  verifyCommand: 'npm run lint',
  testCommand: 'npm test',
  buildCommand: 'npm run build',
};

function seedSystemSettings(deps: RepoDeps, projectId: string): void {
  const target = { scope: 'project' as const, projectId };
  const seed: Record<string, unknown> = { ...SYSTEM_LOCKED_SETTINGS, ...SYSTEM_COMMAND_DEFAULTS };
  for (const [key, value] of Object.entries(seed)) {
    if (getSetting(deps, target, key) === undefined) setSetting(deps, target, key, value, null);
  }
}

function notifyAction(deps: RepoDeps, kind: string, title: string, projectId?: string): void {
  createNotification(deps, {
    event: 'action_required',
    projectId: projectId ?? null,
    title,
    dedupeKey: `system_project:${kind}`,
  });
}

/** 저장소가 확인되면 `setup` → `active`로 바꾸고 점검 결과를 저장한다(FR-PRJ-14·16). */
export async function recheckSystemProject(
  d: SystemProjectDeps,
  project: ProjectRow,
): Promise<{ project: ProjectRow; check: ProjectCheckResult }> {
  const check = await checkProjectFolder(d, project.folderPath);
  const activate = project.status === 'setup' && check.ok;
  saveProjectCheck(d.repo, project.id, check, activate ? { status: 'active' } : {});
  const fresh = getSystemProject(d.repo) ?? project;
  return { project: fresh, check };
}

export async function ensureSystemProject(d: SystemProjectDeps): Promise<SystemProjectResult> {
  const existing = getSystemProject(d.repo);
  if (existing) {
    const { project, check } = await recheckSystemProject(d, existing);
    return { outcome: 'exists', project, check };
  }

  const repoPath = realPathLoose(d.systemRepoPath);
  const release = realPathLoose(d.releaseDir);
  if (isInside(release, repoPath) || isInside(repoPath, release)) {
    notifyAction(
      d.repo,
      'release_dir',
      `기본 프로젝트를 등록하지 않았습니다: 저장소 경로(${d.systemRepoPath})가 실행본 폴더와 겹칩니다.`,
    );
    return { outcome: 'release_dir', project: null, check: null };
  }

  // 같은 실제 경로의 일반 프로젝트가 있으면 그 행을 기본 프로젝트로 바꾼다.
  const sameFolder =
    findProjectByFolder(d.repo, d.systemRepoPath) ??
    listProjects(d.repo).find((p) => realPathLoose(p.folderPath) === repoPath);
  if (sameFolder) {
    markProjectSystem(
      d.repo,
      sameFolder.id,
      sameFolder.status === 'archived' ? 'active' : sameFolder.status,
    );
    const row = getSystemProject(d.repo) as ProjectRow;
    seedSystemSettings(d.repo, row.id);
    const { project, check } = await recheckSystemProject(d, row);
    return { outcome: 'promoted', project, check };
  }

  const clash =
    findProjectBySlug(d.repo, SYSTEM_PROJECT_SLUG) ??
    listProjects(d.repo, { includeDeleted: true }).find(
      (p) => p.slugReleased === 0 && p.ticketPrefix === SYSTEM_PROJECT_PREFIX,
    );
  if (clash) {
    notifyAction(
      d.repo,
      'conflict',
      `기본 프로젝트를 등록하지 않았습니다: 프로젝트 "${clash.name}"이(가) slug 또는 접두어를 사용 중입니다.`,
      clash.id,
    );
    return { outcome: 'conflict', project: null, check: null };
  }

  const check = await checkProjectFolder(d, d.systemRepoPath);
  const project = createProject(d.repo, {
    slug: SYSTEM_PROJECT_SLUG,
    ticketPrefix: SYSTEM_PROJECT_PREFIX,
    name: SYSTEM_PROJECT_NAME,
    description: '이 서비스의 소스 저장소(기본 프로젝트)',
    stack: 'node',
    folderPath: d.systemRepoPath,
    status: check.ok ? 'active' : 'setup',
    createdVia: 'system',
    isSystem: true,
  });
  saveProjectCheck(d.repo, project.id, check);
  seedSystemSettings(d.repo, project.id);
  if (!check.ok) {
    notifyAction(
      d.repo,
      'repo_missing',
      `기본 프로젝트의 저장소를 확인할 수 없습니다(${d.systemRepoPath}). 경로를 확인하고 다시 점검하세요.`,
      project.id,
    );
    return { outcome: 'registered_setup', project, check };
  }
  return { outcome: 'registered', project, check };
}
