import path from 'node:path';
import { and, eq, inArray, notInArray } from 'drizzle-orm';
import { TERMINAL_STATUSES } from '@devserver/shared';
import type { LockProbe } from '../adapters/process/flock.js';
import { getSetting, listProjects, type ProjectRow, type RepoDeps } from '../db/repos/index.js';
import { jobs, tickets } from '../db/schema/index.js';

// 08 3.5절의 기존 스크립트 락 파일(`engine/script-lock.ts`의 `SCRIPT_LOCK_RELPATHS`와 같은 목록. cleanup은 engine을 import할 수 없다).
const SCRIPT_LOCK_RELPATHS = [
  '.claude-plan-logs/run_plan.lock',
  '.claude-spec-logs/generate_spec.lock',
  '.claude-loop-task-logs/loop_task.lock',
] as const;

// 20 3.1절: 진행 중 프로젝트 판정. 7.1절 1단계는 같은 판정을 `BEGIN IMMEDIATE` 트랜잭션 안에서 다시 한다.

/** 진행 중이면 사유(예: `진행 중 프로젝트 SHOP`), 아니면 null. 검사에 실패하면 던진다(호출자가 건너뜀 처리). */
export function projectBusyReason(
  repo: RepoDeps,
  project: ProjectRow,
  lockProbe: LockProbe,
): string | null {
  const label = `진행 중 프로젝트 ${project.slug}`;
  if (project.isSystem) return `${label}(기본 프로젝트)`;
  if (project.status === 'setup') return `${label}(온보딩·import 진행 중)`;
  const job = repo.db
    .select({ id: jobs.id })
    .from(jobs)
    .where(
      and(eq(jobs.projectId, project.id), inArray(jobs.state, ['queued', 'running', 'waiting'])),
    )
    .get();
  if (job) return label;
  const ticket = repo.db
    .select({ id: tickets.id })
    .from(tickets)
    .where(
      and(eq(tickets.projectId, project.id), notInArray(tickets.status, [...TERMINAL_STATUSES])),
    )
    .get();
  if (ticket) return label;
  for (const rel of SCRIPT_LOCK_RELPATHS) {
    if (lockProbe.probe(path.join(project.folderPath, rel)) === 'busy') {
      return `${label}(스크립트 락 사용 중)`;
    }
  }
  return null;
}

/** 삭제 대상이 아닌 프로젝트까지 포함한 모든 등록 프로젝트(삭제된 것 제외) */
export function liveProjects(repo: RepoDeps): ProjectRow[] {
  return listProjects(repo).filter((p) => p.status !== 'deleted' && p.deletedAt === null);
}

export function worktreeRootOf(repo: RepoDeps, dataRoot: string): string {
  const v = getSetting(repo, { scope: 'global' }, 'worktreeRoot');
  return typeof v === 'string' && v.startsWith('/') ? v : path.join(dataRoot, 'worktrees');
}

export function globalString(repo: RepoDeps, key: string): string | null {
  const v = getSetting(repo, { scope: 'global' }, key);
  return typeof v === 'string' && v.startsWith('/') ? v : null;
}

export function globalNumber(repo: RepoDeps, key: string, dflt: number): number {
  const v = getSetting(repo, { scope: 'global' }, key);
  return typeof v === 'number' && Number.isFinite(v) ? v : dflt;
}

export function excludePaths(repo: RepoDeps): string[] {
  const v = getSetting(repo, { scope: 'global' }, 'cleanup.excludePaths');
  return Array.isArray(v)
    ? v.filter((x): x is string => typeof x === 'string' && x.startsWith('/'))
    : [];
}
