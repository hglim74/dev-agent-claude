import fs from 'node:fs';
import path from 'node:path';
import type { GitCli } from '../../adapters/git/index.js';
import type { LockProbe } from '../../adapters/process/flock.js';
import type { DefaultsContext } from '../../config/defaults.js';
import { loadEffectiveSettings } from '../../config/effective.js';
import type { Db } from '../../db/client.js';
import type { RepoDeps } from '../../db/repos/deps.js';
import {
  addSpecApproval,
  createNotification,
  expireApprovals,
  findCommitsByPrefix,
  findTicketByKey,
  findTicketByKeyAnywhere,
  getCommit,
  getPendingApproval,
  getTicket,
  getTicketBranch,
  linkCommitToTicket,
  listProjects,
  listActiveSpecApprovals,
  listJobsByTicket,
  listLiveSpecApprovals,
  recordCommit,
  setProjectSync,
  supersedeSpecApprovals,
  updateTicketBranch,
  type GitCommitRow,
  type ProjectRow,
  type TicketRow,
} from '../../db/repos/index.js';
import { checkProjectFolder } from '../../engine/project-check.js';
import { buildCommitMessage, type CommitKind } from '../../engine/git/commit-message.js';
import { isSecretPath } from '../../engine/git/commit.js';
import { svcError } from '../errors.js';
import type { ProjectService } from '../project-service.js';
import { collectSpecTargets, createSpecApprovalRequest } from './approval.js';
import { readLog } from './gitlog.js';
import {
  MAX_SPEC_FILE_BYTES,
  SPEC_PATHSPECS,
  categoryOf,
  normalizeSpecPath,
} from './paths.js';
import { specEditability, type SpecService } from './service.js';
import type { SpecDocument, SpecRevision } from './types.js';

// 06 4.3절·6.3절·10절, 12 8.2·8.3절: spec 웹 편집·이름 변경·삭제·복원, 외부 수정 감지·동기화,
// "현재 내용 승인", 외부 변경 commit, commit 조회·티켓 연결.
// 모든 웹 편집은 티켓 브랜치(worktree)에서 하고, 저장 1회가 서버가 만드는 commit 1개다(AI는 .git에 쓰지 못한다).

export interface SpecEditOptions {
  repo: RepoDeps;
  git: GitCli;
  projects: ProjectService;
  spec: SpecService;
  ctx: DefaultsContext;
  lockProbe?: LockProbe;
}

export interface EditInput {
  path: string;
  /** 편집을 시작한 시점의 blob 해시(새 파일은 null) */
  baseBlobSha: string | null;
  summary: string;
}

export interface EditResult {
  commitSha: string;
  blobSha: string | null;
  version: string;
  expiredApprovalId: string | null;
  newApprovalId: string | null;
}

export interface SyncResult {
  newRevisionCount: number;
  uncommitted: string[];
  rebuilt: boolean;
  syncError: string | null;
}

interface Target {
  ticket: TicketRow;
  project: ProjectRow;
  wt: string;
  defaultBranch: string;
}

const HEX = /^[0-9a-f]{7,40}$/i;
const SUMMARY_MAX = 60;

function checkSummary(summary: string): string {
  const s = summary.replace(/\s+/g, ' ').trim();
  const n = [...s].length;
  if (n < 1 || n > SUMMARY_MAX) {
    throw svcError('validation_failed', '변경 요약은 1~60자여야 합니다.', {
      details: [{ path: 'summary', message: '1~60자' }],
    });
  }
  return s;
}

/** 편집·삭제·이름 변경 대상은 `spec/` 아래 `.md`(또는 승인 대상 아닌 가이드 편집) */
function editablePath(raw: string, opts: { allowGuide: boolean }): string {
  const p = normalizeSpecPath(raw);
  if (!p) throw svcError('path_denied', '허용되지 않는 경로입니다.');
  const cat = categoryOf(p);
  const ok = cat === 'guide' ? opts.allowGuide : (cat === 'spec' || cat === 'index') && p.endsWith('.md');
  if (!ok) {
    throw svcError(
      cat === 'guide' || cat === 'decisions' ? 'not_editable' : 'path_denied',
      cat === 'guide' || cat === 'decisions'
        ? '이 파일은 이 방법으로 바꿀 수 없습니다.'
        : 'spec/ 안의 .md 파일만 바꿀 수 있습니다.',
    );
  }
  return p;
}

const kindOf = (p: string): CommitKind => {
  const c = categoryOf(p);
  return c === 'guide' ? 'guide' : c === 'decisions' ? 'decisions' : 'spec';
};

export class SpecEditService {
  private readonly tails = new Map<string, Promise<unknown>>();

  constructor(private readonly o: SpecEditOptions) {}

  /** 같은 티켓·프로젝트의 쓰기를 순서대로 실행한다. */
  private serial<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.tails.get(key) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(fn);
    this.tails.set(key, next);
    void next.finally(() => {
      if (this.tails.get(key) === next) this.tails.delete(key);
    }).catch(() => undefined);
    return next;
  }

  private tx<T>(fn: (r: RepoDeps) => T): T {
    const repo = this.o.repo;
    return repo.db.transaction((tx) => fn({ ...repo, db: tx as unknown as Db }));
  }

  // ---- 공통 ----

  private async target(ticketRef: string, rawPaths: readonly string[]): Promise<Target> {
    const ticket = findTicketByKeyAnywhere(this.o.repo, ticketRef) ?? getTicket(this.o.repo, ticketRef);
    if (!ticket) throw svcError('not_found', '티켓을 찾을 수 없습니다.');
    const project = this.o.projects.resolve(ticket.projectId);
    for (const raw of rawPaths) {
      const cat = categoryOf(normalizeSpecPath(raw) ?? 'x');
      const ed = specEditability(ticket, cat);
      if (!ed.editable) throw svcError('not_editable', ed.reason ?? '편집할 수 없습니다.');
    }
    const running = listJobsByTicket(this.o.repo, ticket.id).find(
      (j) => (j.kind as string) === 'merge_sub' && j.state === 'running',
    );
    if (running) {
      throw svcError('not_editable', '하위 티켓 머지 중입니다. 끝난 뒤 다시 저장하세요.');
    }
    const wt = getTicketBranch(this.o.repo, ticket.id)?.worktreePath ?? null;
    if (!wt || !fs.existsSync(wt)) {
      throw svcError('not_editable', '티켓 작업 폴더가 없어 편집할 수 없습니다.');
    }
    const eff = loadEffectiveSettings(this.o.repo, this.o.ctx, { projectId: project.id });
    return {
      ticket,
      project,
      wt,
      defaultBranch: String(eff.values['git.defaultBranch'] ?? 'main'),
    };
  }

  private async blobAtHead(wt: string, rel: string): Promise<string | null> {
    const r = await this.o.git.run(wt, ['rev-parse', '--verify', '--quiet', `HEAD:${rel}`], {
      allowFailure: true,
    });
    return r.code === 0 ? r.stdout.trim() : null;
  }

  private async contentOf(wt: string, blob: string): Promise<string> {
    const r = await this.o.git.run(wt, ['cat-file', 'blob', blob], { allowFailure: true });
    return r.code === 0 ? r.stdout : '';
  }

  /** 기준 blob이 현재와 같은지 확인하고, 다르면 `edit_conflict`(현재 내용 포함) */
  private async assertBase(t: Target, rel: string, base: string | null): Promise<string | null> {
    const cur = await this.blobAtHead(t.wt, rel);
    if (cur !== base) {
      throw svcError('edit_conflict', '편집을 시작한 뒤 문서가 바뀌었습니다. 최신 내용으로 다시 편집하세요.', {
        current: {
          path: rel,
          blobSha: cur,
          content: cur ? await this.contentOf(t.wt, cur) : '',
        },
      });
    }
    return cur;
  }

  /** index에 올라간 변경이 없고 대상 경로에 미커밋 변경이 없어야 한다. */
  private async assertClean(t: Target, rels: readonly string[]): Promise<void> {
    const staged = await this.o.git.run(t.wt, ['diff', '--cached', '--name-only'], {
      allowFailure: true,
    });
    if (staged.stdout.trim() !== '') {
      throw svcError('dirty_worktree', '작업 폴더에 commit되지 않은 변경이 있어 저장할 수 없습니다.');
    }
    const st = await this.o.git.run(
      t.wt,
      ['status', '--porcelain', '--untracked-files=all', '--', ...rels],
      { allowFailure: true, env: { GIT_LITERAL_PATHSPECS: '1' } },
    );
    if (st.stdout.trim() !== '') {
      throw svcError('dirty_worktree', '대상 파일에 commit되지 않은 변경이 있어 저장할 수 없습니다.');
    }
  }

  private async commitStaged(
    t: Target,
    rels: readonly string[],
    msg: string,
  ): Promise<string> {
    const git = this.o.git;
    await git.run(t.wt, ['add', '-A', '--', ...rels], { env: { GIT_LITERAL_PATHSPECS: '1' } });
    const staged = await git.run(t.wt, ['diff', '--cached', '--name-only']);
    if (staged.stdout.trim() === '') {
      throw svcError('nothing_to_commit', '바뀐 내용이 없습니다.');
    }
    const r = await git.run(t.wt, ['commit', '-q', '-m', msg], { allowFailure: true });
    if (r.code !== 0) {
      await git.run(t.wt, ['reset', '-q', '--', ...rels], { allowFailure: true });
      throw svcError('internal_error', `commit하지 못했습니다: ${`${r.stderr}${r.stdout}`.trim().slice(0, 300)}`);
    }
    const sha = (await git.run(t.wt, ['rev-parse', 'HEAD'])).stdout.trim();
    const subject = msg.split('\n', 1)[0] as string;
    recordCommit(this.o.repo, {
      projectId: t.project.id,
      sha,
      ticketId: t.ticket.id,
      runId: null,
      linkSource: 'server',
      origin: 'server',
      isMerge: 0,
      onDefaultBranch: 0,
      subject,
      committedAt: this.o.repo.clock.now(),
    });
    updateTicketBranch(this.o.repo, t.ticket.id, { headCommit: sha });
    return sha;
  }

  /** `spec_approval` 중의 저장: 기존 승인 요청을 만료하고 새 commit으로 다시 만든다(05 10.1절). */
  private async refreshApproval(
    t: Target,
    sha: string,
  ): Promise<{ expiredApprovalId: string | null; newApprovalId: string | null }> {
    const cur = getTicket(this.o.repo, t.ticket.id) as TicketRow;
    if (cur.status !== 'spec_approval') return { expiredApprovalId: null, newApprovalId: null };
    const pending = getPendingApproval(this.o.repo, cur.id);
    const targets = await collectSpecTargets(this.o.git, t.wt, t.defaultBranch);
    return this.tx((r) => {
      expireApprovals(r, cur.id, 'spec 문서가 편집되어 새 요청으로 대체', 'spec');
      const next = createSpecApprovalRequest(r, cur, {
        commitSha: sha,
        targets: targets.targets,
        ...(pending?.returnStatus ? { returnStatus: pending.returnStatus } : {}),
      });
      return { expiredApprovalId: pending?.kind === 'spec' ? pending.id : null, newApprovalId: next.id };
    });
  }

  private async result(t: Target, sha: string, rel: string): Promise<EditResult> {
    const refreshed = await this.refreshApproval(t, sha);
    const blobSha = await this.blobAtHead(t.wt, rel);
    const doc = await this.o.spec.documentAt(t.project.id, t.ticket.key, rel).catch(() => null);
    return { commitSha: sha, blobSha, version: doc?.version ?? '', ...refreshed };
  }

  // ---- 편집·이름 변경·삭제·복원 ----

  async editFile(ticketRef: string, input: EditInput, data: Buffer): Promise<EditResult> {
    const rel = editablePath(input.path, { allowGuide: true });
    const summary = checkSummary(input.summary);
    if (data.length > MAX_SPEC_FILE_BYTES) {
      throw svcError('file_too_large', '파일은 1MB를 넘을 수 없습니다.');
    }
    if (!rel.endsWith('.md')) throw svcError('path_denied', 'Markdown(.md) 파일만 저장할 수 있습니다.');
    const text = data.toString('utf8');
    if (Buffer.byteLength(text, 'utf8') !== data.length || text.includes('\0')) {
      throw svcError('validation_failed', 'UTF-8 텍스트만 저장할 수 있습니다.', {
        details: [{ path: 'file', message: 'UTF-8 텍스트가 아닙니다.' }],
      });
    }
    const t = await this.target(ticketRef, [rel]);
    return this.serial(`t:${t.ticket.id}`, async () => {
      await this.assertBase(t, rel, input.baseBlobSha);
      await this.assertClean(t, [rel]);
      const abs = path.join(t.wt, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, text);
      const msg = buildCommitMessage({
        kind: kindOf(rel),
        summary,
        ticketKey: t.ticket.key,
        specAction: 'edit',
      });
      let sha: string;
      try {
        sha = await this.commitStaged(t, [rel], msg);
      } catch (e) {
        await this.restoreFile(t, rel, input.baseBlobSha);
        throw e;
      }
      return this.result(t, sha, rel);
    });
  }

  /** commit에 실패했을 때 작업 파일을 편집 전 상태로 되돌린다. */
  private async restoreFile(t: Target, rel: string, base: string | null): Promise<void> {
    if (base) {
      await this.o.git.run(t.wt, ['checkout', 'HEAD', '--', rel], { allowFailure: true });
    } else {
      fs.rmSync(path.join(t.wt, rel), { force: true });
    }
  }

  async renameFile(
    ticketRef: string,
    input: { from: string; to: string; baseBlobSha: string | null; summary: string },
  ): Promise<EditResult> {
    const from = editablePath(input.from, { allowGuide: false });
    const to = editablePath(input.to, { allowGuide: false });
    const summary = checkSummary(input.summary);
    const t = await this.target(ticketRef, [from, to]);
    return this.serial(`t:${t.ticket.id}`, async () => {
      if ((await this.blobAtHead(t.wt, from)) === null) {
        throw svcError('not_found', '문서를 찾을 수 없습니다.');
      }
      await this.assertBase(t, from, input.baseBlobSha);
      if ((await this.blobAtHead(t.wt, to)) !== null || fs.existsSync(path.join(t.wt, to))) {
        throw svcError('path_exists', '같은 이름의 문서가 이미 있습니다.');
      }
      await this.assertClean(t, [from, to]);
      fs.mkdirSync(path.dirname(path.join(t.wt, to)), { recursive: true });
      fs.renameSync(path.join(t.wt, from), path.join(t.wt, to));
      const msg = buildCommitMessage({
        kind: 'spec',
        summary,
        ticketKey: t.ticket.key,
        specAction: 'edit',
      });
      const sha = await this.commitStaged(t, [from, to], msg);
      return this.result(t, sha, to);
    });
  }

  async deleteFile(
    ticketRef: string,
    input: { path: string; baseBlobSha: string | null; summary: string },
  ): Promise<EditResult> {
    const rel = editablePath(input.path, { allowGuide: false });
    const summary = checkSummary(input.summary);
    const t = await this.target(ticketRef, [rel]);
    return this.serial(`t:${t.ticket.id}`, async () => {
      if ((await this.blobAtHead(t.wt, rel)) === null) {
        throw svcError('not_found', '문서를 찾을 수 없습니다.');
      }
      await this.assertBase(t, rel, input.baseBlobSha);
      await this.assertClean(t, [rel]);
      fs.rmSync(path.join(t.wt, rel), { force: true });
      const msg = buildCommitMessage({
        kind: 'spec',
        summary,
        ticketKey: t.ticket.key,
        specAction: 'edit',
      });
      const sha = await this.commitStaged(t, [rel], msg);
      return this.result(t, sha, rel);
    });
  }

  /** 06 6.3절: 선택한 버전의 내용을 담은 새 개정을 만든다. 이력을 지우지 않는다. */
  async restore(
    ticketRef: string,
    input: { path: string; fromCommitSha: string; baseBlobSha: string | null; summary: string },
  ): Promise<EditResult> {
    const rel = editablePath(input.path, { allowGuide: true });
    const summary = checkSummary(input.summary);
    if (!HEX.test(input.fromCommitSha)) {
      throw svcError('commit_not_found', '해당 commit을 찾을 수 없습니다.');
    }
    const t = await this.target(ticketRef, [rel]);
    return this.serial(`t:${t.ticket.id}`, async () => {
      const git = this.o.git;
      const full = await git.run(t.wt, ['rev-parse', '--verify', '--quiet', `${input.fromCommitSha}^{commit}`], {
        allowFailure: true,
      });
      if (full.code !== 0) throw svcError('commit_not_found', '해당 commit을 찾을 수 없습니다.');
      const from = full.stdout.trim();
      // 삭제 개정을 고르면 삭제 직전 내용을 되살린다.
      let blob = await this.blobIn(t.wt, from, rel);
      if (blob === null) blob = await this.blobIn(t.wt, `${from}^`, rel);
      if (blob === null) throw svcError('commit_not_found', '그 버전에는 이 문서가 없습니다.');
      const size = Number((await git.run(t.wt, ['cat-file', '-s', blob])).stdout.trim());
      if (size > MAX_SPEC_FILE_BYTES) throw svcError('file_too_large', '파일은 1MB를 넘을 수 없습니다.');
      await this.assertBase(t, rel, input.baseBlobSha);
      await this.assertClean(t, [rel]);
      const abs = path.join(t.wt, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, await this.contentOf(t.wt, blob));
      const msg = buildCommitMessage({
        kind: kindOf(rel),
        summary,
        ticketKey: t.ticket.key,
        specAction: 'restore',
        restoreFrom: from,
      });
      let sha: string;
      try {
        sha = await this.commitStaged(t, [rel], msg);
      } catch (e) {
        await this.restoreFile(t, rel, input.baseBlobSha);
        throw e;
      }
      return this.result(t, sha, rel);
    });
  }

  private async blobIn(cwd: string, rev: string, rel: string): Promise<string | null> {
    const r = await this.o.git.run(cwd, ['rev-parse', '--verify', '--quiet', `${rev}:${rel}`], {
      allowFailure: true,
    });
    return r.code === 0 ? r.stdout.trim() : null;
  }

  // ---- 현재 내용 승인 ----

  async approveCurrent(
    projectRef: string,
    input: { path: string; blobSha: string },
    adminId: string | null,
  ): Promise<SpecDocument> {
    const rel = normalizeSpecPath(input.path);
    if (!rel) throw svcError('path_denied', '허용되지 않는 경로입니다.');
    if (categoryOf(rel) !== 'spec' || !rel.endsWith('.md')) {
      throw svcError('validation_failed', 'spec 문서만 승인할 수 있습니다.', {
        details: [{ path: 'path', message: 'spec/ 아래 .md' }],
      });
    }
    const project = this.o.projects.resolve(projectRef);
    return this.serial(`p:${project.id}`, async () => {
      const doc = await this.o.spec.documentAt(project.id, 'default', rel);
      if (!doc || doc.blobSha === null) throw svcError('not_found', '문서를 찾을 수 없습니다.');
      if (doc.blobSha !== input.blobSha) {
        throw svcError('stale_target', '문서가 바뀌었습니다. 새로 고친 뒤 다시 확인하세요.', {
          current: { path: rel, blobSha: doc.blobSha },
        });
      }
      if (doc.approvalStatus === 'approved') throw svcError('already_approved', '이미 승인된 내용입니다.');
      if (doc.approvalStatus === 'deprecated') {
        throw svcError('validation_failed', '폐기된 문서는 승인할 수 없습니다.');
      }
      if (doc.revisingTicketKeys.length > 0) {
        throw svcError(
          'in_ticket_review',
          `티켓에서 개정 중인 문서입니다(${doc.revisingTicketKeys.join(', ')}). 해당 티켓의 승인 절차를 따르세요.`,
        );
      }
      const tip = (await this.o.git.run(project.folderPath, ['rev-parse', 'refs/heads/' + (await this.defaultBranch(project))])).stdout.trim();
      this.tx((r) => {
        addSpecApproval(r, {
          projectId: project.id,
          path: rel,
          blobSha: input.blobSha,
          commitSha: tip,
          basis: 'manual',
          reason: '기본 브랜치의 현재 내용 승인',
          approvalId: null,
          ticketId: null,
          approvedBy: adminId,
        });
        // 같은 경로의 다른 내용 승인은 더 이상 유효하지 않다(8.4절).
        supersedeSpecApprovals(r, project.id, rel, input.blobSha);
      });
      return (await this.o.spec.documentAt(project.id, 'default', rel)) as SpecDocument;
    });
  }

  private async defaultBranch(project: ProjectRow): Promise<string> {
    const eff = loadEffectiveSettings(this.o.repo, this.o.ctx, { projectId: project.id });
    return String(eff.values['git.defaultBranch'] ?? 'main');
  }

  // ---- 외부 수정 감지·동기화 (06 10절) ----

  async sync(projectRef: string): Promise<SyncResult> {
    const project = this.o.projects.resolve(projectRef);
    return this.serial(`p:${project.id}`, () => this.detect(project));
  }

  /** 06 10절: 5분 주기 감지. 반환 함수로 멈춘다. */
  startPeriodic(intervalMs: number): () => void {
    const timer = setInterval(() => {
      void (async () => {
        for (const p of listProjects(this.o.repo).filter((x) => x.status === 'active')) {
          await this.detectQuietly(p.id);
        }
      })();
    }, intervalMs);
    timer.unref();
    return () => clearInterval(timer);
  }

  /** 문서 페이지를 열 때 부른다. 실패해도 조회를 막지 않는다. */
  async detectQuietly(projectRef: string): Promise<void> {
    try {
      await this.sync(projectRef);
    } catch {
      // 실패 사유는 sync_error에 기록되어 트리 응답에 담긴다.
    }
  }

  private async detect(project: ProjectRow): Promise<SyncResult> {
    const git = this.o.git;
    const cwd = project.folderPath;
    const branch = await this.defaultBranch(project);
    const result: SyncResult = { newRevisionCount: 0, uncommitted: [], rebuilt: false, syncError: null };
    try {
      const tipR = await git.run(cwd, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`], {
        allowFailure: true,
      });
      if (tipR.code !== 0) {
        // 아직 commit이 없는 저장소: 읽을 이력이 없다.
        this.tx((r) => setProjectSync(r, project.id, { syncError: null }));
        result.uncommitted = await this.o.spec.uncommittedPaths(project.id);
        return result;
      }
      const tip = tipR.stdout.trim();
      let last = project.lastSyncedCommit;
      if (last) {
        const anc = await git.run(cwd, ['merge-base', '--is-ancestor', last, tip], { allowFailure: true });
        if (anc.code !== 0) {
          result.rebuilt = true; // 이력 재작성: 색인을 전체 재구성한다.
          last = null;
        }
      }
      const range = last ? [`${last}..${tip}`] : [tip];
      const log = await readLog(git, cwd, [
        '--first-parent',
        '--diff-merges=first-parent',
        ...range,
        '--',
        ...SPEC_PATHSPECS,
      ]);
      const fresh: Array<{ c: (typeof log)[number]; ticket: TicketRow | undefined }> = [];
      for (const c of [...log].reverse()) {
        if (getCommit(this.o.repo, project.id, c.sha)) continue;
        // 첫 동기화에서는 서버가 알지 못하는 과거 commit을 "새 개정"으로 세지 않는다.
        if (!project.lastSyncedCommit && !result.rebuilt) continue;
        const ticket = c.ticketKey ? findTicketByKey(this.o.repo, project.id, c.ticketKey) : undefined;
        fresh.push({ c, ticket });
      }
      this.tx((r) => {
        for (const { c, ticket } of fresh) {
          recordCommit(r, {
            projectId: project.id,
            sha: c.sha,
            ticketId: ticket?.id ?? null,
            runId: null,
            linkSource: ticket ? 'trailer' : null,
            origin: 'external',
            isMerge: 0,
            onDefaultBranch: 1,
            subject: c.subject,
            committedAt: c.at,
          });
          // 승인 문서의 내용이 바뀌면 이전 내용의 승인은 효력을 잃는다("승인 후 외부 수정" → draft).
          for (const f of c.files) {
            if (categoryOf(f.path) === 'spec') supersedeSpecApprovals(r, project.id, f.path, f.blobSha);
          }
        }
        setProjectSync(r, project.id, { lastSyncedCommit: tip, syncError: null });
      });
      result.newRevisionCount = fresh.length;
      result.uncommitted = await this.o.spec.uncommittedPaths(project.id);
      const changedDocs = new Set(fresh.flatMap((f) => f.c.files.map((x) => x.path)));
      for (const p of result.uncommitted) changedDocs.add(p);
      if (changedDocs.size > 0 && (fresh.length > 0 || result.uncommitted.length > 0)) {
        const sig = `${tip}:${[...result.uncommitted].sort().join(',')}:${fresh.length}`;
        createNotification(this.o.repo, {
          event: 'external_change',
          projectId: project.id,
          title: `${project.name}: spec·가이드 문서 ${changedDocs.size}건이 외부에서 바뀌었습니다.`,
          dedupeKey: `external_change:${project.id}:${sig}`,
        });
      }
      return result;
    } catch (e) {
      const reason = e instanceof Error ? e.message.slice(0, 300) : String(e);
      this.tx((r) => setProjectSync(r, project.id, { syncError: reason }));
      throw svcError('sync_failed', `동기화하지 못했습니다: ${reason}`);
    }
  }

  async externalCommit(
    projectRef: string,
    input: { paths: readonly string[]; summary: string },
  ): Promise<{ commitSha: string }> {
    const summary = checkSummary(input.summary);
    const project = this.o.projects.resolve(projectRef);
    const rels = input.paths.map((p) => {
      const n = normalizeSpecPath(p);
      if (!n) throw svcError('path_denied', '허용되지 않는 경로입니다.');
      if (isSecretPath(n)) throw svcError('path_denied', '비밀 파일은 commit할 수 없습니다.');
      return n;
    });
    if (rels.length === 0) throw svcError('nothing_to_commit', 'commit할 파일이 없습니다.');
    return this.serial(`p:${project.id}`, async () => {
      const git = this.o.git;
      const cwd = project.folderPath;
      const branch = await this.defaultBranch(project);
      const head = await git.run(cwd, ['symbolic-ref', '--quiet', '--short', 'HEAD'], { allowFailure: true });
      if (head.code !== 0 || head.stdout.trim() !== branch) {
        throw svcError('not_default_branch', `프로젝트 폴더가 기본 브랜치(${branch})가 아닙니다.`);
      }
      if (this.o.lockProbe) {
        const chk = await checkProjectFolder({ git, lockProbe: this.o.lockProbe }, cwd);
        if (chk.scriptLocked) {
          throw svcError('script_locked', '기존 스크립트가 폴더의 락을 잡고 있어 commit할 수 없습니다.');
        }
      }
      const dirty = new Set(await this.o.spec.uncommittedPaths(project.id));
      const targets = [...new Set(rels)].filter((p) => dirty.has(p));
      if (targets.length === 0) throw svcError('nothing_to_commit', '미커밋 변경이 없는 파일입니다.');
      const cats = new Set(targets.map((p) => kindOf(p)));
      const kind: CommitKind = cats.has('spec') ? 'spec' : cats.has('guide') ? 'guide' : 'decisions';
      const msg = buildCommitMessage({ kind, summary, specAction: 'external' });
      await git.run(cwd, ['add', '-A', '--', ...targets], { env: { GIT_LITERAL_PATHSPECS: '1' } });
      const r = await git.run(cwd, ['commit', '-q', '-m', msg, '--', ...targets], {
        allowFailure: true,
        env: { GIT_LITERAL_PATHSPECS: '1' },
      });
      if (r.code !== 0) {
        await git.run(cwd, ['reset', '-q', '--', ...targets], { allowFailure: true });
        throw svcError('nothing_to_commit', `commit하지 못했습니다: ${`${r.stderr}${r.stdout}`.trim().slice(0, 300)}`);
      }
      const sha = (await git.run(cwd, ['rev-parse', 'HEAD'])).stdout.trim();
      const blobs = new Map<string, string | null>();
      for (const p of targets) blobs.set(p, await this.blobIn(cwd, 'HEAD', p));
      this.tx((rr) => {
        recordCommit(rr, {
          projectId: project.id,
          sha,
          ticketId: null,
          runId: null,
          linkSource: null,
          origin: 'external',
          isMerge: 0,
          onDefaultBranch: 1,
          subject: msg.split('\n', 1)[0] as string,
          committedAt: rr.clock.now(),
        });
        setProjectSync(rr, project.id, { lastSyncedCommit: sha, syncError: null });
        for (const p of targets) {
          if (categoryOf(p) === 'spec') supersedeSpecApprovals(rr, project.id, p, blobs.get(p) ?? null);
        }
      });
      return { commitSha: sha };
    });
  }

  // ---- commit 조회·연결 (06 7.2절, 12 8.3절) ----

  private commitDto(project: ProjectRow, row: GitCommitRow) {
    const t = row.ticketId ? getTicket(this.o.repo, row.ticketId) : undefined;
    return {
      sha: row.sha,
      ticketKey: t?.key ?? null,
      runId: row.runId,
      linkSource: row.linkSource,
      origin: row.origin,
      isMerge: row.isMerge === 1,
      onDefaultBranch: row.onDefaultBranch === 1,
      subject: row.subject,
      committedAt: row.committedAt,
      pushedAt: row.pushedAt,
      url:
        project.githubOwner && project.githubRepo
          ? `https://github.com/${project.githubOwner}/${project.githubRepo}/commit/${row.sha}`
          : null,
    };
  }

  /** 해시 접두어로 commit과 그 commit이 바꾼 spec·가이드 개정을 찾는다. */
  async commitInfo(projectRef: string, rawSha: string) {
    if (!HEX.test(rawSha)) throw svcError('commit_not_found', '해당 commit을 찾을 수 없습니다.');
    const project = this.o.projects.resolve(projectRef);
    const git = this.o.git;
    const cwd = project.folderPath;
    const dis = await git.run(cwd, ['rev-parse', '--disambiguate=' + rawSha.toLowerCase()], { allowFailure: true });
    const cands = dis.stdout.split('\n').map((s) => s.trim()).filter(Boolean);
    const commits: string[] = [];
    for (const c of cands) {
      const ty = await git.run(cwd, ['cat-file', '-t', c], { allowFailure: true });
      if (ty.stdout.trim() === 'commit') commits.push(c);
    }
    const rows = findCommitsByPrefix(this.o.repo, project.id, rawSha).map((r) => r.sha);
    const all = [...new Set([...commits, ...rows])];
    if (all.length === 0) throw svcError('commit_not_found', '해당 commit을 찾을 수 없습니다.');
    if (all.length > 1) throw svcError('ambiguous_sha', '해시가 여러 commit과 일치합니다. 더 길게 입력하세요.');
    const sha = all[0] as string;
    let row = getCommit(this.o.repo, project.id, sha);
    const log = await readLog(git, cwd, ['-1', sha, '--', ...SPEC_PATHSPECS]);
    if (!row) {
      const info = (await git.run(cwd, ['show', '-s', '--format=%ct%x1f%s%x1f%P', sha])).stdout.trim().split('\x1f');
      row = {
        projectId: project.id,
        sha,
        ticketId: null,
        runId: null,
        linkSource: null,
        origin: 'external',
        isMerge: (info[2] ?? '').split(' ').filter(Boolean).length > 1 ? 1 : 0,
        onDefaultBranch: 0,
        subject: info[1] ?? '',
        committedAt: Number(info[0] ?? 0) * 1000,
        pushedAt: null,
      };
    }
    const approved = new Set(
      listActiveSpecApprovals(this.o.repo, project.id).map((a) => `${a.path}\0${a.blobSha}`),
    );
    const revisions: SpecRevision[] = [];
    for (const l of log) {
      for (const f of l.files) {
        if (!normalizeSpecPath(f.path)) continue;
        const action = (l.action ?? null) as SpecRevision['action'];
        revisions.push({
          commitSha: l.sha,
          path: f.path,
          previousPath: f.oldPath,
          version: '',
          action,
          summary: l.subject.replace(/^[a-z]+(\([^)]*\))?!?:\s*/, '').replace(/\s*\[[A-Za-z0-9_-]+\]\s*$/, ''),
          author: action === 'edit' || action === 'restore' ? 'admin' : action === null || action === 'external' ? 'external' : 'ai',
          ticketKey: l.ticketKey,
          runId: l.runId,
          approvalStatus: f.blobSha && approved.has(`${f.path}\0${f.blobSha}`) ? 'approved' : null,
          linesAdded: f.added,
          linesDeleted: f.deleted,
          createdAt: l.at,
        });
      }
    }
    return { commit: this.commitDto(project, row), revisions };
  }

  /** "티켓 없음" commit만 연결한다. DB에만 저장하고 commit 메시지는 바꾸지 않는다. */
  async linkCommit(projectRef: string, rawSha: string, ticketRef: string) {
    const info = await this.commitInfo(projectRef, rawSha);
    const project = this.o.projects.resolve(projectRef);
    const ticket = findTicketByKey(this.o.repo, project.id, ticketRef.toUpperCase());
    if (!ticket) throw svcError('not_found', '티켓을 찾을 수 없습니다.');
    let row = getCommit(this.o.repo, project.id, info.commit.sha);
    if (row?.ticketId) throw svcError('already_linked', '이미 티켓에 연결된 commit입니다.');
    if (info.commit.ticketKey) throw svcError('already_linked', '이미 티켓에 연결된 commit입니다.');
    if (!row) {
      row = recordCommit(this.o.repo, {
        projectId: project.id,
        sha: info.commit.sha,
        ticketId: null,
        runId: null,
        linkSource: null,
        origin: 'external',
        isMerge: info.commit.isMerge ? 1 : 0,
        onDefaultBranch: info.commit.onDefaultBranch ? 1 : 0,
        subject: info.commit.subject,
        committedAt: info.commit.committedAt,
      });
    }
    if (!linkCommitToTicket(this.o.repo, project.id, row.sha, ticket.id)) {
      throw svcError('already_linked', '이미 티켓에 연결된 commit입니다.');
    }
    return this.commitDto(project, getCommit(this.o.repo, project.id, row.sha) as GitCommitRow);
  }

  /** 승인 기록이 아직 필요한 경로가 있는지(시험·진단용) */
  liveApprovalCount(projectId: string, rel: string): number {
    return listLiveSpecApprovals(this.o.repo, projectId, rel).length;
  }
}
