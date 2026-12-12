import fs from 'node:fs';
import path from 'node:path';
import {
  IMMUTABLE_PROJECT_FIELDS,
  type ProjectStatus,
  type ProjectStack,
  type UpdateProjectRequest,
} from '@devserver/shared';
import type { GhCli, GitCli } from '../adapters/git/index.js';
import type { LockProbe } from '../adapters/process/flock.js';
import {
  isInside,
  loadEffectiveSettings,
  realPathLoose,
  type DefaultsContext,
} from '../config/index.js';
import type { Db } from '../db/client.js';
import {
  addTrashEntry,
  appendAudit,
  countProjectTickets,
  findProjectBySlug,
  finishJob,
  getProject,
  listActiveJobsByProject,
  listLiveBranchesByProject,
  listProjects,
  getTicket,
  saveProjectCheck,
  updateProjectInfo,
  updateProjectStatus,
  type ProjectRow,
  type RepoDeps,
} from '../db/repos/index.js';
import { checkProjectFolder, type ProjectCheckResult } from '../engine/project-check.js';
import { recheckSystemProject, type SystemProjectDeps } from '../engine/system-project.js';
import type { EventBus } from '../events/bus.js';
import { makeEtagValue } from './etag.js';
import { svcError } from './errors.js';

// 03 FR-PRJ-2~8·14, 12 4.1절, 16 2.9절: 프로젝트 목록·조회·수정·점검·보관·삭제.
// 온보딩·import(Step 27·28)와 원격 연결 변경(FR-PRJ-6)은 이 서비스가 아니다.

export interface ProjectDto {
  id: string;
  slug: string;
  ticketPrefix: string;
  name: string;
  description: string;
  stack: ProjectStack;
  folderPath: string;
  status: ProjectStatus;
  createdVia: ProjectRow['createdVia'];
  isSystem: boolean;
  originUrl: string | null;
  githubOwner: string | null;
  githubRepo: string | null;
  /** 원격 미연결 표시용 */
  remoteConnected: boolean;
  openTicketCount: number;
  waitingCount: number;
  lastActivityAt: number;
  checkResult: ProjectCheckResult | null;
  checkedAt: number | null;
  archivedAt: number | null;
  createdAt: number;
  updatedAt: number;
  etag: string;
}

export interface Actor {
  userId: string | null;
  ip: string | null;
}

export interface DeletionPreview {
  folderPath: string;
  repo: string | null;
  uncommittedCount: number;
  unpushedCommitCount: number;
  unmergedBranchCount: number;
  canDeleteFolder: boolean;
  folderBlockReason: string | null;
  canDeleteRepo: boolean;
  repoBlockReason: string | null;
}

export interface DeletionResult {
  target: 'registration' | 'folder' | 'repo';
  ok: boolean;
  message: string;
  manualUrl: string | null;
}

export interface ProjectServiceOptions {
  repo: RepoDeps;
  bus: EventBus;
  dataRoot: string;
  ctx: DefaultsContext;
  git: GitCli;
  gh: GhCli;
  lockProbe: LockProbe;
  system: Pick<SystemProjectDeps, 'git' | 'lockProbe' | 'systemRepoPath' | 'releaseDir'>;
}

const utcStamp = (ms: number): string =>
  new Date(ms).toISOString().replace(/[-:]/g, '').slice(0, 15) + 'Z';

export class ProjectService {
  constructor(private readonly o: ProjectServiceOptions) {}

  // ---- 조회 ----

  /** slug 또는 ID로 찾는다. 삭제됨·해제된 slug는 없는 것으로 본다. */
  resolve(ref: string): ProjectRow {
    const p = getProject(this.o.repo, ref) ?? findProjectBySlug(this.o.repo, ref);
    if (!p || p.status === 'deleted' || (p.slugReleased === 1 && p.slug === ref)) {
      throw svcError('not_found', '프로젝트를 찾을 수 없습니다.');
    }
    return p;
  }

  toDto(p: ProjectRow): ProjectDto {
    const counts = countProjectTickets(this.o.repo, p.id);
    return {
      id: p.id,
      slug: p.slug,
      ticketPrefix: p.ticketPrefix,
      name: p.name,
      description: p.description,
      stack: p.stack,
      folderPath: p.folderPath,
      status: p.status,
      createdVia: p.createdVia,
      isSystem: p.isSystem === 1,
      originUrl: p.originUrl,
      githubOwner: p.githubOwner,
      githubRepo: p.githubRepo,
      remoteConnected: p.originUrl !== null,
      openTicketCount: counts.open,
      waitingCount: counts.waiting,
      lastActivityAt: p.lastActivityAt,
      checkResult: p.checkResultJson ? (JSON.parse(p.checkResultJson) as ProjectCheckResult) : null,
      checkedAt: p.checkedAt,
      archivedAt: p.archivedAt,
      createdAt: p.createdAt,
      updatedAt: p.updatedAt,
      etag: makeEtagValue(p.updatedAt),
    };
  }

  list(q: { q?: string | undefined; includeArchived?: boolean | undefined }): ProjectDto[] {
    const needle = q.q?.trim().toLowerCase() ?? '';
    return listProjects(this.o.repo)
      .filter((p) => q.includeArchived === true || p.status !== 'archived')
      .filter(
        (p) =>
          needle === '' ||
          p.name.toLowerCase().includes(needle) ||
          p.slug.toLowerCase().includes(needle),
      )
      .map((p) => this.toDto(p));
  }

  get(ref: string): ProjectDto {
    return this.toDto(this.resolve(ref));
  }

  // ---- 수정 (FR-PRJ-4) ----

  update(ref: string, rawBody: unknown, body: UpdateProjectRequest, actor: Actor): ProjectDto {
    const p = this.resolve(ref);
    const sent = IMMUTABLE_PROJECT_FIELDS.filter(
      (k) => typeof rawBody === 'object' && rawBody !== null && k in rawBody,
    );
    if (sent.length > 0) {
      throw svcError('immutable_field', `바꿀 수 없는 필드입니다: ${sent.join(', ')}`, {
        details: sent.map((k) => ({ path: k, message: '변경할 수 없습니다' })),
      });
    }
    if (p.isSystem === 1 && body.stack !== undefined && body.stack !== p.stack) {
      throw svcError('system_project', '기본 프로젝트의 스택은 바꿀 수 없습니다.');
    }
    if (p.status === 'archived') {
      throw svcError('project_read_only', '보관된 프로젝트는 수정할 수 없습니다.');
    }
    const before = { name: p.name, description: p.description, stack: p.stack };
    const next = updateProjectInfo(this.o.repo, p.id, body);
    if (!next) throw svcError('not_found', '프로젝트를 찾을 수 없습니다.');
    appendAudit(this.o.repo, {
      actorType: 'admin',
      actorId: actor.userId,
      action: 'project.update',
      targetType: 'project',
      targetId: p.id,
      projectId: p.id,
      before,
      after: { name: next.name, description: next.description, stack: next.stack },
      result: 'success',
      ip: actor.ip,
    });
    this.o.bus.publish({ type: 'project.updated', projectId: p.id });
    return this.toDto(next);
  }

  // ---- 점검 (FR-PRJ-14) ----

  async check(ref: string): Promise<{ checkResult: ProjectCheckResult; checkedAt: number }> {
    const p = this.resolve(ref);
    if (p.isSystem === 1) {
      // 저장소가 확인되면 setup → active(03 8.1절)
      const { project, check } = await recheckSystemProject(
        { repo: this.o.repo, ...this.o.system },
        p,
      );
      return { checkResult: check, checkedAt: project.checkedAt ?? this.o.repo.clock.now() };
    }
    const check = await checkProjectFolder(
      { git: this.o.git, lockProbe: this.o.lockProbe },
      p.folderPath,
    );
    saveProjectCheck(this.o.repo, p.id, check);
    return { checkResult: check, checkedAt: this.o.repo.clock.now() };
  }

  // ---- 보관·해제 (FR-PRJ-7) ----

  archive(ref: string, body: { stopRunning: boolean }, actor: Actor): ProjectDto {
    const p = this.resolve(ref);
    if (p.isSystem === 1) throw svcError('system_project', '기본 프로젝트는 보관할 수 없습니다.');
    if (p.status !== 'active') {
      throw svcError('invalid_project_status', '사용 중인 프로젝트만 보관할 수 있습니다.');
    }
    const running = listActiveJobsByProject(this.o.repo, p.id).filter((j) => j.state === 'running');
    if (running.length > 0 && !body.stopRunning) {
      throw svcError('job_running', '실행 중인 작업이 있습니다. 중지 후 보관을 선택하세요.', {
        current: { runningJobs: running.length },
      });
    }
    for (const j of running) {
      this.o.bus.publish({
        type: 'job.stop_requested',
        projectId: p.id,
        ticketId: j.ticketId,
        data: { jobId: j.id },
      });
    }
    updateProjectStatus(this.o.repo, p.id, 'archived');
    this.audit(actor, 'project.archive', p, {
      stopRunning: body.stopRunning,
      stopped: running.length,
    });
    this.o.bus.publish({ type: 'project.updated', projectId: p.id });
    return this.toDto(getProject(this.o.repo, p.id) as ProjectRow);
  }

  unarchive(ref: string, actor: Actor): ProjectDto {
    const p = this.resolve(ref);
    if (p.isSystem === 1) throw svcError('system_project', '기본 프로젝트는 보관 대상이 아닙니다.');
    if (p.status !== 'archived') {
      throw svcError('invalid_project_status', '보관된 프로젝트만 해제할 수 있습니다.');
    }
    // 보류했던 대기 작업은 `queued`로 남아 있으므로 `active`가 되면 스케줄러가 다시 집는다.
    updateProjectStatus(this.o.repo, p.id, 'active');
    this.audit(actor, 'project.unarchive', p, {});
    this.o.bus.publish({ type: 'project.updated', projectId: p.id });
    return this.toDto(getProject(this.o.repo, p.id) as ProjectRow);
  }

  // ---- 삭제 (FR-PRJ-8, 03 3절) ----

  private allowedRoots(): string[] {
    const eff = loadEffectiveSettings(this.o.repo, this.o.ctx);
    return (eff.values['allowedRoots'] as string[]).map((r) => realPathLoose(r));
  }

  /** 로컬 폴더 삭제를 거부해야 하면 사유(03 3.2절 5·6) */
  private folderBlock(p: ProjectRow, check: ProjectCheckResult): string | null {
    if (!check.folderExists) return '프로젝트 폴더가 없습니다.';
    const real = realPathLoose(p.folderPath);
    const roots = this.allowedRoots();
    if (!roots.some((r) => isInside(r, real) && r !== real)) {
      return '폴더가 허용 루트(allowedRoots) 밖이거나 허용 루트 자체입니다.';
    }
    const data = realPathLoose(this.o.dataRoot);
    if (real === data || isInside(real, data)) return '서버 데이터 폴더(dataRoot)를 포함합니다.';
    for (const install of [this.o.system.releaseDir, this.o.system.systemRepoPath]) {
      if (isInside(real, realPathLoose(install))) return '실행 중인 서버의 설치 폴더를 포함합니다.';
    }
    if (check.scriptLocked) return '기존 스크립트가 폴더의 락을 잡고 있습니다.';
    return null;
  }

  private async repoBlock(p: ProjectRow): Promise<string | null> {
    if (p.githubOwner === null || p.githubRepo === null)
      return 'GitHub 저장소가 연결되어 있지 않습니다.';
    const r = await this.o.gh
      .run(this.o.dataRoot, ['auth', 'status'], { allowFailure: true })
      .catch(() => null);
    const text = r ? `${r.stdout}\n${r.stderr}` : '';
    if (!text.includes('delete_repo')) {
      return 'delete_repo 권한이 없습니다. `gh auth refresh -s delete_repo`를 실행하거나 GitHub 웹에서 삭제하세요.';
    }
    return null;
  }

  private async unpushedCount(p: ProjectRow, check: ProjectCheckResult): Promise<number> {
    if (!check.isGitRepo || check.origin === null) return 0;
    const r = await this.o.git.run(p.folderPath, ['rev-list', '--count', '@{upstream}..HEAD'], {
      allowFailure: true,
    });
    return r.code === 0 ? Number.parseInt(r.stdout.trim(), 10) || 0 : 0;
  }

  async deletionPreview(ref: string): Promise<DeletionPreview> {
    const p = this.resolve(ref);
    if (p.isSystem === 1) throw svcError('system_project', '기본 프로젝트는 삭제할 수 없습니다.');
    const check = await checkProjectFolder(
      { git: this.o.git, lockProbe: this.o.lockProbe },
      p.folderPath,
    );
    const folderBlockReason = this.folderBlock(p, check);
    const repoBlockReason = await this.repoBlock(p);
    return {
      folderPath: p.folderPath,
      repo: p.githubOwner && p.githubRepo ? `${p.githubOwner}/${p.githubRepo}` : null,
      uncommittedCount: check.uncommittedCount,
      unpushedCommitCount: await this.unpushedCount(p, check),
      unmergedBranchCount: listLiveBranchesByProject(this.o.repo, p.id).length,
      canDeleteFolder: folderBlockReason === null,
      folderBlockReason,
      canDeleteRepo: repoBlockReason === null,
      repoBlockReason,
    };
  }

  /**
   * 삭제: 사전 검사 → worktree 정리 → 폴더 이동 → 서버 등록 삭제 → GitHub 삭제.
   * `assertReauth`는 폴더·저장소를 고른 경우에만 부른다.
   */
  async delete(
    ref: string,
    body: { confirmSlug: string; deleteFolder: boolean; deleteRepo: boolean },
    actor: Actor,
    opts: { assertReauth?: () => void } = {},
  ): Promise<{ results: DeletionResult[] }> {
    const p = this.resolve(ref);
    if (p.isSystem === 1) throw svcError('system_project', '기본 프로젝트는 삭제할 수 없습니다.');
    if (body.confirmSlug !== p.slug) {
      throw svcError('validation_failed', '확인용 slug가 일치하지 않습니다.', {
        details: [{ path: 'confirmSlug', message: 'slug를 정확히 입력하세요' }],
      });
    }
    if (body.deleteFolder || body.deleteRepo) opts.assertReauth?.();

    // 사전 검사
    const active = listActiveJobsByProject(this.o.repo, p.id);
    const running = active.filter((j) => j.state === 'running');
    if (running.length > 0) {
      const keys = running
        .map((j) => getTicket(this.o.repo, j.ticketId)?.key)
        .filter((k): k is string => k !== undefined);
      throw svcError('job_running', '실행 중인 작업이 있어 삭제할 수 없습니다. 먼저 중지하세요.', {
        current: { runningTickets: keys },
      });
    }
    const check = await checkProjectFolder(
      { git: this.o.git, lockProbe: this.o.lockProbe },
      p.folderPath,
    );
    if (body.deleteFolder) {
      if (check.scriptLocked) {
        throw svcError(
          'script_locked',
          '기존 스크립트가 폴더의 락을 잡고 있어 폴더를 삭제할 수 없습니다.',
        );
      }
      const reason = this.folderBlock(p, check);
      if (reason !== null) throw svcError('folder_delete_denied', reason);
    }

    // worktree 정리
    await this.cleanupWorktrees(p, check);

    const results: DeletionResult[] = [];

    // 폴더 이동(실패하면 서버 등록 삭제도 중단)
    if (body.deleteFolder) {
      const trash = path.join(
        this.o.dataRoot,
        'trash',
        `${p.slug}-${utcStamp(this.o.repo.clock.now())}`,
      );
      try {
        fs.mkdirSync(path.dirname(trash), { recursive: true, mode: 0o700 });
        fs.renameSync(p.folderPath, trash);
      } catch (e) {
        this.audit(actor, 'project.delete', p, { target: 'folder', ok: false }, 'failure');
        throw svcError(
          'folder_move_failed',
          `폴더를 휴지통으로 옮기지 못했습니다(${(e as NodeJS.ErrnoException).code ?? '오류'}). 권한을 확인한 뒤 다시 시도하세요.`,
        );
      }
      addTrashEntry(this.o.repo, {
        projectId: p.id,
        kind: 'project_folder',
        originalPath: p.folderPath,
        trashPath: trash,
      });
      results.push({
        target: 'folder',
        ok: true,
        message: `폴더를 휴지통으로 옮겼습니다(30일 보관): ${trash}`,
        manualUrl: null,
      });
    }

    // 서버 등록 삭제
    this.o.repo.db.transaction((tx) => {
      const d: RepoDeps = { ...this.o.repo, db: tx as unknown as Db };
      for (const j of active) finishJob(d, j.id, 'canceled');
      updateProjectStatus(d, p.id, 'deleted');
    });
    results.unshift({
      target: 'registration',
      ok: true,
      message:
        '서버 등록을 삭제했습니다. 로컬 폴더와 GitHub 저장소는 선택하지 않으면 그대로 남습니다.',
      manualUrl: null,
    });
    this.o.bus.publish({ type: 'project.deleted', projectId: p.id });

    // GitHub 삭제(실패해도 앞의 결과는 유지)
    if (body.deleteRepo) results.push(await this.deleteRepo(p));

    this.audit(actor, 'project.delete', p, {
      deleteFolder: body.deleteFolder,
      deleteRepo: body.deleteRepo,
      results: results.map((r) => ({ target: r.target, ok: r.ok })),
    });
    return { results };
  }

  private async deleteRepo(p: ProjectRow): Promise<DeletionResult> {
    const slug = p.githubOwner && p.githubRepo ? `${p.githubOwner}/${p.githubRepo}` : null;
    const url = slug ? `https://github.com/${slug}/settings` : null;
    if (!slug) {
      return {
        target: 'repo',
        ok: false,
        message: '저장소 삭제 실패: 연결된 저장소가 없습니다.',
        manualUrl: null,
      };
    }
    try {
      const r = await this.o.gh.run(this.o.dataRoot, ['repo', 'delete', slug, '--yes'], {
        allowFailure: true,
      });
      if (r.code === 0) {
        return {
          target: 'repo',
          ok: true,
          message: `GitHub 저장소 ${slug}을(를) 삭제했습니다.`,
          manualUrl: null,
        };
      }
    } catch {
      /* 아래 실패 결과로 처리 */
    }
    return {
      target: 'repo',
      ok: false,
      message: '저장소 삭제 실패. GitHub 웹에서 직접 삭제하세요.',
      manualUrl: url,
    };
  }

  /** 미커밋 변경이 없으면 `git worktree remove`, 있으면 휴지통으로 옮기고 `worktree prune` */
  private async cleanupWorktrees(p: ProjectRow, check: ProjectCheckResult): Promise<void> {
    const branches = listLiveBranchesByProject(this.o.repo, p.id).filter(
      (b) => b.worktreePath !== null,
    );
    for (const b of branches) {
      const wt = b.worktreePath as string;
      if (!fs.existsSync(wt)) continue;
      let removed = false;
      if (check.isGitRepo) {
        const r = await this.o.git.run(p.folderPath, ['worktree', 'remove', wt], {
          allowFailure: true,
        });
        removed = r.code === 0;
      }
      if (!removed && fs.existsSync(wt)) {
        const dest = path.join(
          this.o.dataRoot,
          'trash',
          `${p.slug}-${b.ticketKey}-worktree-${utcStamp(this.o.repo.clock.now())}`,
        );
        fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
        fs.renameSync(wt, dest);
        addTrashEntry(this.o.repo, {
          projectId: p.id,
          kind: 'worktree',
          originalPath: wt,
          trashPath: dest,
        });
      }
    }
    if (branches.length > 0 && check.isGitRepo) {
      await this.o.git.run(p.folderPath, ['worktree', 'prune'], { allowFailure: true });
    }
  }

  private audit(
    actor: Actor,
    action: string,
    p: ProjectRow,
    after: unknown,
    result: 'success' | 'failure' = 'success',
  ): void {
    appendAudit(this.o.repo, {
      actorType: 'admin',
      actorId: actor.userId,
      action,
      targetType: 'project',
      targetId: p.id,
      projectId: p.id,
      before: { status: p.status },
      after,
      result,
      ip: actor.ip,
    });
  }
}
