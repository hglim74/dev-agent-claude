import type { GitCli } from '../../adapters/git/index.js';
import type { DefaultsContext } from '../../config/defaults.js';
import { loadEffectiveSettings } from '../../config/effective.js';
import type { RepoDeps } from '../../db/repos/deps.js';
import {
  findTicketByKey,
  getComment,
  listAnchorsByPath,
  findTicketByKeyAnywhere,
  getTicket,
  listActiveSpecApprovals,
  listSubtasks,
  listTickets,
  type ProjectRow,
} from '../../db/repos/index.js';
import { branchNameFor } from '../../engine/git/worktree.js';
import { worktreeHolding } from '../../engine/git/util.js';
import { isTerminalStatus } from '@devserver/shared';
import { svcError } from '../errors.js';
import type { ProjectService } from '../project-service.js';
import { countChanges, unifiedPatch } from './diff.js';
import { readLog, parseRawNumstat, type LogCommit } from './gitlog.js';
import {
  MAX_SPEC_FILE_BYTES,
  SPEC_PATHSPECS,
  categoryOf,
  firstHeading,
  hasDeprecatedMarker,
  normalizeSpecPath,
} from './paths.js';
import { renderMarkdown, type RenderResult } from './render.js';
import type {
  SpecApprovalStatus,
  SpecDiffFile,
  SpecDocument,
  SpecRevision,
  SpecRevisionAction,
} from './types.js';
import {
  computeBranchSeq,
  computeConfirmedVersions,
  confirmedName,
  revisionName,
  versionLabel,
  type CommitChanges,
  type VersionState,
} from './versions.js';

// 06 4.1~4.2·6절, 12 8.1절: 문서 색인·트리·조회·개정 이력·diff. 원본은 Git이고 DB는 승인 기록만 읽는다(06 3절).
// 확정본은 프로젝트 폴더의 작업 파일이 아니라 기본 브랜치 ref에서 읽는다.

export interface SpecServiceOptions {
  repo: RepoDeps;
  git: GitCli;
  projects: ProjectService;
  ctx: DefaultsContext;
}

interface RefCtx {
  project: ProjectRow;
  cwd: string;
  /** 'default' 또는 티켓키 */
  ref: string;
  ticket: { id: string; key: string; title: string; status: string; waitingFor: string } | null;
  defaultBranch: string;
  /** 읽는 ref의 끝 commit(없으면 null: 아직 commit이 없는 저장소) */
  tip: string | null;
  defaultTip: string | null;
  /** 티켓 브랜치가 갈라진 기본 브랜치 commit */
  base: string | null;
}

export interface SpecTreeQuery {
  ref?: string;
  approvalStatus?: SpecApprovalStatus[];
  includeDeprecated?: boolean;
}

export interface SpecBranch {
  ref: string;
  ticketKey: string | null;
  title: string;
}

const HEX = /^[0-9a-f]{7,40}$/i;
const REF_KEY = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const SEARCH_LIMIT = 200;
const BLOB_CACHE_MAX = 400;
const WRITE_ACTIONS = new Set(['write', 'cross-check', 'optimize', 'implement']);

const SPEC_ACTIONS: ReadonlySet<string> = new Set([
  'write',
  'cross-check',
  'optimize',
  'implement',
  'edit',
  'restore',
  'external',
]);

/** 06 4.3절: 웹 편집이 가능한 티켓 상태 */
export function specEditability(
  ticket: { status: string; waitingFor: string } | null,
  category: SpecDocument['category'],
  atCommit = false,
): { editable: boolean; reason: string | null } {
  if (atCommit) return { editable: false, reason: '과거 버전은 편집할 수 없습니다.' };
  if (!ticket) return { editable: false, reason: '기본 브랜치는 직접 편집할 수 없습니다. 수정 요청을 사용하세요.' };
  if (category === 'decisions' || category === 'asset') {
    return { editable: false, reason: '이 파일은 웹에서 편집할 수 없습니다.' };
  }
  const { status, waitingFor } = ticket;
  const answering = waitingFor === 'answer' || waitingFor === 'action';
  const ok =
    category === 'guide'
      ? (status === 'documenting' && answering) || status === 'spec_approval'
      : status === 'spec_approval' ||
        ((status === 'spec_writing' || status === 'spec_review') && answering);
  return ok
    ? { editable: true, reason: null }
    : { editable: false, reason: '지금 티켓 상태에서는 편집할 수 없습니다. 수정 요청을 사용하세요.' };
}

export class SpecService {
  private readonly blobs = new Map<string, string>();

  constructor(private readonly o: SpecServiceOptions) {}

  // ---- ref 해석 ----

  private async tipOf(cwd: string, rev: string): Promise<string | null> {
    const r = await this.o.git.run(cwd, ['rev-parse', '--verify', '--quiet', `${rev}^{commit}`], {
      allowFailure: true,
    });
    return r.code === 0 ? r.stdout.trim() : null;
  }

  private async refCtx(projectRef: string, ref = 'default'): Promise<RefCtx> {
    const project = this.o.projects.resolve(projectRef);
    const eff = loadEffectiveSettings(this.o.repo, this.o.ctx, { projectId: project.id });
    const defaultBranch = String(eff.values['git.defaultBranch'] ?? 'main');
    const cwd = project.folderPath;
    const defaultTip = await this.tipOf(cwd, `refs/heads/${defaultBranch}`);
    if (ref === 'default') {
      return { project, cwd, ref, ticket: null, defaultBranch, tip: defaultTip, defaultTip, base: null };
    }
    if (!REF_KEY.test(ref)) throw svcError('not_found', '브랜치를 찾을 수 없습니다.');
    const t = findTicketByKey(this.o.repo, project.id, ref.toUpperCase());
    if (!t) throw svcError('not_found', '티켓을 찾을 수 없습니다.');
    const tip = await this.tipOf(cwd, `refs/heads/${branchNameFor(t.key)}`);
    if (!tip) throw svcError('not_found', '티켓 브랜치를 찾을 수 없습니다.');
    let base: string | null = null;
    if (defaultTip) {
      const mb = await this.o.git.run(cwd, ['merge-base', defaultTip, tip], { allowFailure: true });
      base = mb.code === 0 ? mb.stdout.trim() : null;
    }
    return {
      project,
      cwd,
      ref: t.key,
      ticket: { id: t.id, key: t.key, title: t.title, status: t.status, waitingFor: t.waitingFor },
      defaultBranch,
      tip,
      defaultTip,
      base,
    };
  }

  /** `commit` 또는 `default`·티켓키를 commit으로 바꾼다. 없으면 `commit_not_found` */
  private async resolveRev(c: RefCtx, rev: string): Promise<string> {
    let sha: string | null = null;
    if (HEX.test(rev)) sha = await this.tipOf(c.cwd, rev);
    else if (rev === 'default') sha = c.defaultTip;
    else if (REF_KEY.test(rev)) {
      const t = findTicketByKey(this.o.repo, c.project.id, rev.toUpperCase());
      if (t) sha = await this.tipOf(c.cwd, `refs/heads/${branchNameFor(t.key)}`);
    }
    if (!sha) throw svcError('commit_not_found', '해당 commit을 찾을 수 없습니다.');
    return sha;
  }

  // ---- 읽기 도우미 ----

  private async blobText(cwd: string, spec: string, size?: number): Promise<string | null> {
    if (size !== undefined && size > MAX_SPEC_FILE_BYTES) return null;
    const cached = this.blobs.get(spec);
    if (cached !== undefined && /^[0-9a-f]{40,64}$/.test(spec)) return cached;
    const r = await this.o.git.run(cwd, ['cat-file', 'blob', spec], { allowFailure: true });
    if (r.code !== 0) return null;
    if (/^[0-9a-f]{40,64}$/.test(spec)) {
      if (this.blobs.size >= BLOB_CACHE_MAX) this.blobs.clear();
      this.blobs.set(spec, r.stdout);
    }
    return r.stdout;
  }

  private async blobSize(cwd: string, spec: string): Promise<number | null> {
    const r = await this.o.git.run(cwd, ['cat-file', '-s', spec], { allowFailure: true });
    return r.code === 0 ? Number(r.stdout.trim()) : null;
  }

  private commitChanges(log: readonly LogCommit[]): CommitChanges[] {
    return [...log].reverse().map((c) => ({ sha: c.sha, at: c.at, files: c.files }));
  }

  /** 기본 브랜치 first-parent 이력으로 센 확정 버전 */
  private async confirmedAt(cwd: string, tip: string | null): Promise<VersionState> {
    if (!tip) return { counts: new Map(), deleted: new Map(), updatedAt: new Map() };
    const log = await readLog(this.o.git, cwd, [
      '--first-parent',
      '--diff-merges=first-parent',
      tip,
      '--',
      ...SPEC_PATHSPECS,
    ]);
    return computeConfirmedVersions(this.commitChanges(log));
  }

  private async branchLog(c: RefCtx): Promise<LogCommit[]> {
    if (!c.ticket || !c.base || !c.tip) return [];
    return readLog(this.o.git, c.cwd, ['--no-merges', `${c.base}..${c.tip}`, '--', ...SPEC_PATHSPECS]);
  }

  // ---- 트리 ----

  async branches(projectRef: string): Promise<{ items: SpecBranch[] }> {
    const c = await this.refCtx(projectRef);
    const items: SpecBranch[] = [
      { ref: 'default', ticketKey: null, title: `기본 브랜치 (${c.defaultBranch})` },
    ];
    for (const r of await this.revisingTickets(c)) {
      items.push({ ref: r.key, ticketKey: r.key, title: r.title });
    }
    return { items };
  }

  /** 하위 티켓이 아닌 비종료 티켓 중, 브랜치에서 spec·가이드를 바꾼 것과 바꾼 경로 */
  private async revisingTickets(
    c: RefCtx,
  ): Promise<Array<{ key: string; title: string; paths: Set<string> }>> {
    const out: Array<{ key: string; title: string; paths: Set<string> }> = [];
    if (!c.defaultTip) return out;
    for (const t of listTickets(this.o.repo, c.project.id, { limit: 500 })) {
      if (t.parentId !== null || isTerminalStatus(t.status)) continue;
      const tip = await this.tipOf(c.cwd, `refs/heads/${branchNameFor(t.key)}`);
      if (!tip) continue;
      const mb = await this.o.git.run(c.cwd, ['merge-base', c.defaultTip, tip], { allowFailure: true });
      if (mb.code !== 0) continue;
      const d = await this.o.git.run(
        c.cwd,
        ['-c', 'core.quotePath=false', 'diff', '--name-only', '-M', mb.stdout.trim(), tip, '--', ...SPEC_PATHSPECS],
        { allowFailure: true },
      );
      const paths = new Set(d.stdout.split('\n').filter((p) => p !== ''));
      if (paths.size > 0) out.push({ key: t.key, title: t.title, paths });
    }
    return out;
  }

  /** 읽는 브랜치가 checkout된 작업 폴더의 미커밋 변경 경로 */
  private async uncommitted(c: RefCtx): Promise<Set<string>> {
    const branch = c.ticket ? branchNameFor(c.ticket.key) : c.defaultBranch;
    let dir: string | null = null;
    try {
      dir = await worktreeHolding(this.o.git, c.cwd, branch);
    } catch {
      dir = null;
    }
    if (!dir) return new Set();
    const r = await this.o.git.run(
      dir,
      ['-c', 'core.quotePath=false', 'status', '--porcelain', '-z', '--untracked-files=all', '--', ...SPEC_PATHSPECS],
      { allowFailure: true },
    );
    const set = new Set<string>();
    const parts = r.stdout.split('\0');
    for (let i = 0; i < parts.length; i++) {
      const e = parts[i] as string;
      if (e.length < 4) continue;
      set.add(e.slice(3));
      if (e[0] === 'R' || e[0] === 'C') i++; // 다음 항목은 원래 경로
    }
    return set;
  }

  private async documents(c: RefCtx, includeDeleted: boolean): Promise<SpecDocument[]> {
    if (!c.tip) return [];
    const ls = await this.o.git.run(
      c.cwd,
      ['-c', 'core.quotePath=false', 'ls-tree', '-r', '-l', c.tip, '--', ...SPEC_PATHSPECS],
      { allowFailure: true },
    );
    const files: Array<{ path: string; blob: string; size: number }> = [];
    for (const line of ls.stdout.split('\n')) {
      const m = /^\d+ blob ([0-9a-f]+)\s+(\d+)\t(.*)$/.exec(line);
      if (m && normalizeSpecPath(m[3] as string)) {
        files.push({ path: m[3] as string, blob: m[1] as string, size: Number(m[2]) });
      }
    }
    files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

    const defaultState = await this.confirmedAt(c.cwd, c.defaultTip);
    let baseCounts = defaultState.counts;
    let branch = { seq: new Map<string, number>(), origin: new Map<string, string>() };
    const updated = new Map(defaultState.updatedAt);
    let deletedMap = defaultState.deleted;
    let tipTime = 0;
    if (c.ticket) {
      baseCounts = (await this.confirmedAt(c.cwd, c.base)).counts;
      const log = await this.branchLog(c);
      branch = computeBranchSeq(this.commitChanges(log));
      for (const l of log) for (const f of l.files) updated.set(f.path, Math.max(updated.get(f.path) ?? 0, l.at));
      deletedMap = new Map();
      for (const l of [...log].reverse()) {
        for (const f of l.files) {
          if (f.status === 'D') deletedMap.set(f.path, l.at);
          else deletedMap.delete(f.path);
        }
      }
    }
    if (c.tip) {
      const t = await this.o.git.run(c.cwd, ['show', '-s', '--format=%ct', c.tip], { allowFailure: true });
      tipTime = Number(t.stdout.trim() || 0) * 1000;
    }

    const approved = new Set(
      listActiveSpecApprovals(this.o.repo, c.project.id).map((a) => `${a.path}\0${a.blobSha}`),
    );
    const revising = c.ticket ? [] : await this.revisingTickets(c);
    const dirty = await this.uncommitted(c);
    const inReview = c.ticket?.status === 'spec_review' || c.ticket?.status === 'spec_approval';

    const versionOf = (path: string): { version: string; defaultVersion: string | null; seq: number } => {
      const defaultN = defaultState.counts.get(path) ?? 0;
      if (!c.ticket) return { version: confirmedName(defaultN), defaultVersion: null, seq: 0 };
      const seq = branch.seq.get(path) ?? 0;
      const baseN = baseCounts.get(branch.origin.get(path) ?? path) ?? 0;
      return {
        version: versionLabel(baseN, seq),
        defaultVersion: defaultN > baseN ? confirmedName(defaultN) : null,
        seq,
      };
    };

    const docs: SpecDocument[] = [];
    for (const f of files) {
      const category = categoryOf(f.path);
      let title: string | null = null;
      let deprecated = false;
      if (f.path.endsWith('.md') && f.size <= MAX_SPEC_FILE_BYTES) {
        const text = await this.blobText(c.cwd, f.blob);
        if (text !== null) {
          title = firstHeading(text);
          deprecated = hasDeprecatedMarker(text);
        }
      }
      const v = versionOf(f.path);
      let status: SpecApprovalStatus | null = null;
      if (category === 'spec') {
        status = deprecated
          ? 'deprecated'
          : approved.has(`${f.path}\0${f.blob}`)
            ? 'approved'
            : inReview && v.seq > 0
              ? 'in_review'
              : 'draft';
      }
      docs.push({
        path: f.path,
        category,
        title,
        blobSha: f.blob,
        version: v.version,
        defaultVersion: v.defaultVersion,
        approvalStatus: status,
        revisingTicketKeys: revising.filter((r) => r.paths.has(f.path)).map((r) => r.key),
        hasUncommitted: dirty.has(f.path),
        deletedAt: null,
        updatedAt: updated.get(f.path) ?? tipTime,
      });
    }
    if (includeDeleted) {
      const present = new Set(files.map((f) => f.path));
      for (const [path, at] of deletedMap) {
        if (present.has(path) || !normalizeSpecPath(path)) continue;
        const v = versionOf(path);
        docs.push({
          path,
          category: categoryOf(path),
          title: null,
          blobSha: null,
          version: v.version,
          defaultVersion: v.defaultVersion,
          approvalStatus: categoryOf(path) === 'spec' ? 'deprecated' : null,
          revisingTicketKeys: [],
          hasUncommitted: false,
          deletedAt: at,
          updatedAt: at,
        });
      }
      docs.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    }
    return docs;
  }

  async tree(projectRef: string, q: SpecTreeQuery = {}) {
    const c = await this.refCtx(projectRef, q.ref ?? 'default');
    const wantStatus = q.approvalStatus ?? [];
    const includeDeprecated = q.includeDeprecated === true || wantStatus.includes('deprecated');
    let items = await this.documents(c, includeDeprecated);
    if (!includeDeprecated) {
      items = items.filter((d) => d.approvalStatus !== 'deprecated' && d.deletedAt === null);
    }
    if (wantStatus.length > 0) {
      items = items.filter((d) => d.approvalStatus !== null && wantStatus.includes(d.approvalStatus));
    }
    return {
      headCommit: c.tip,
      syncedAt: c.project.syncedAt ?? null,
      syncError: c.project.syncError ?? null,
      items,
    };
  }

  // ---- 검색 ----

  async search(projectRef: string, q: string, ref = 'default') {
    const term = q.trim();
    if ([...term].length < 2) {
      throw svcError('validation_failed', '검색어는 2자 이상이어야 합니다.', {
        details: [{ path: 'q', message: '2자 이상' }],
      });
    }
    const c = await this.refCtx(projectRef, ref);
    const needle = term.toLowerCase();
    const items: Array<{ path: string; title: string | null; line: number; snippet: string }> = [];
    for (const d of await this.documents(c, false)) {
      if (items.length >= SEARCH_LIMIT) break;
      if (d.approvalStatus === 'deprecated' || !d.path.endsWith('.md') || !d.blobSha) continue;
      if (d.path.toLowerCase().includes(needle)) {
        items.push({ path: d.path, title: d.title, line: 0, snippet: '' });
      }
      const text = await this.blobText(c.cwd, d.blobSha);
      if (text === null) continue;
      const lines = text.split('\n');
      for (let i = 0; i < lines.length && items.length < SEARCH_LIMIT; i++) {
        const l = (lines[i] as string).replace(/\r$/, '');
        if (l.toLowerCase().includes(needle)) {
          items.push({ path: d.path, title: d.title, line: i + 1, snippet: l.trim().slice(0, 200) });
        }
      }
    }
    return { items };
  }

  // ---- 파일 ----

  private editability(c: RefCtx, doc: SpecDocument, atCommit: boolean): { editable: boolean; reason: string | null } {
    return specEditability(c.ticket, doc.category, atCommit);
  }

  /** 한 문서의 현재 색인 항목(없으면 null). 편집 직후 버전·승인 상태를 응답에 담는다. */
  async documentAt(projectRef: string, ref: string, path: string): Promise<SpecDocument | null> {
    const c = await this.refCtx(projectRef, ref);
    return (await this.documents(c, false)).find((d) => d.path === path) ?? null;
  }

  /** 프로젝트 폴더(기본 브랜치)의 미커밋 변경 경로(06 10절) */
  async uncommittedPaths(projectRef: string): Promise<string[]> {
    const c = await this.refCtx(projectRef);
    return [...(await this.uncommitted(c))].sort();
  }

  /** 비종료 요청 티켓 중 이 경로를 바꾼 티켓 키 */
  async revisingKeys(projectRef: string, path: string): Promise<string[]> {
    const c = await this.refCtx(projectRef);
    return (await this.revisingTickets(c)).filter((r) => r.paths.has(path)).map((r) => r.key);
  }

  private async locate(
    projectRef: string,
    rawPath: string,
    ref: string | undefined,
    commit: string | undefined,
  ) {
    const path = normalizeSpecPath(rawPath);
    if (!path) throw svcError('path_denied', '허용되지 않는 경로입니다.');
    const c = await this.refCtx(projectRef, ref ?? 'default');
    let rev = c.tip;
    if (commit !== undefined) {
      if (!HEX.test(commit)) throw svcError('commit_not_found', '해당 commit을 찾을 수 없습니다.');
      rev = await this.tipOf(c.cwd, commit);
      if (!rev) throw svcError('commit_not_found', '해당 commit을 찾을 수 없습니다.');
    }
    if (!rev) throw svcError('not_found', '문서를 찾을 수 없습니다.');
    const spec = `${rev}:${path}`;
    const size = await this.blobSize(c.cwd, spec);
    if (size === null) throw svcError('not_found', '문서를 찾을 수 없습니다.');
    const sha = (await this.o.git.run(c.cwd, ['rev-parse', spec])).stdout.trim();
    return { c, path, rev, size, blobSha: sha, atCommit: commit !== undefined };
  }

  async file(
    projectRef: string,
    q: { path: string; ref?: string; commit?: string; render?: boolean },
  ) {
    const l = await this.locate(projectRef, q.path, q.ref, q.commit);
    if (l.size > MAX_SPEC_FILE_BYTES) {
      throw svcError('file_too_large', '1MB를 넘는 파일은 렌더링하지 않습니다. 원문을 내려받으세요.');
    }
    const content = (await this.blobText(l.c.cwd, l.blobSha)) ?? '';
    const docs = await this.documents(l.c, false);
    const found = docs.find((d) => d.path === l.path);
    const document: SpecDocument = found
      ? { ...found, blobSha: l.blobSha }
      : {
          path: l.path,
          category: categoryOf(l.path),
          title: firstHeading(content),
          blobSha: l.blobSha,
          version: '',
          defaultVersion: null,
          approvalStatus: null,
          revisingTicketKeys: [],
          hasUncommitted: false,
          deletedAt: null,
          updatedAt: 0,
        };
    if (l.atCommit) {
      const h = await this.history(projectRef, l.path, q.ref);
      const rev = h.items.find((r) => r.commitSha === l.rev || r.commitSha.startsWith(q.commit ?? '-'));
      if (rev) document.version = rev.version;
      document.title = firstHeading(content);
    }
    const ed = this.editability(l.c, document, l.atCommit);
    let rendered: RenderResult | null = null;
    if (q.render && l.path.endsWith('.md')) {
      const paths = new Set(docs.map((d) => d.path));
      rendered = renderMarkdown(content, { docPath: l.path, exists: (p) => paths.has(p) });
    }
    return {
      document,
      content,
      commitSha: l.rev,
      editable: ed.editable,
      notEditableReason: ed.reason,
      anchors: this.anchorsOf(l.c, l.path, content),
      ...(rendered ? { rendered } : {}),
    };
  }

  /** 06 4.4절: 이 문서에 붙은 검토 코멘트(그 브랜치 티켓의 것). 인용한 줄이 바뀌었으면 `stale` */
  private anchorsOf(c: RefCtx, path: string, content: string) {
    if (!c.ticket) return [];
    const ticketId = c.ticket.id;
    const lines = content.split('\n');
    const out = [];
    for (const a of listAnchorsByPath(this.o.repo, path)) {
      const cm = getComment(this.o.repo, a.commentId);
      if (!cm || cm.ticketId !== ticketId || cm.deletedAt !== null) continue;
      const quoteGone = a.quote !== null && a.quote !== '' && !content.includes(a.quote);
      const rangeGone =
        a.lineStart !== null && a.lineStart > lines.length;
      out.push({
        commentId: cm.id,
        ticketKey: c.ticket.key,
        body: cm.body,
        path: a.path,
        commitSha: a.commitSha,
        heading: a.heading,
        lineStart: a.lineStart,
        lineEnd: a.lineEnd,
        quote: a.quote,
        resolvedAt: a.resolvedAt,
        stale: quoteGone || rangeGone,
        createdAt: cm.createdAt,
      });
    }
    return out;
  }

  async raw(projectRef: string, q: { path: string; ref?: string; commit?: string }) {
    const l = await this.locate(projectRef, q.path, q.ref, q.commit);
    const content = (await this.blobText(l.c.cwd, l.blobSha)) ?? '';
    return { fileName: l.path.split('/').pop() as string, content };
  }

  // ---- 이력 ----

  private toRevision(
    project: { id: string },
    approved: Set<string>,
    l: LogCommit,
    f: LogCommit['files'][number],
    version: string,
  ): SpecRevision {
    const action = l.action && SPEC_ACTIONS.has(l.action) ? (l.action as SpecRevisionAction) : null;
    const author: SpecRevision['author'] =
      action === null || action === 'external'
        ? 'external'
        : action === 'edit' || action === 'restore'
          ? 'admin'
          : WRITE_ACTIONS.has(action)
            ? 'ai'
            : 'external';
    void project;
    return {
      commitSha: l.sha,
      path: f.path,
      previousPath: f.oldPath,
      version,
      action,
      summary: summaryOf(l.subject),
      author,
      ticketKey: l.ticketKey,
      runId: l.runId,
      approvalStatus:
        f.blobSha && approved.has(`${f.path}\0${f.blobSha}`)
          ? 'approved'
          : f.status === 'D'
            ? 'deprecated'
            : null,
      linesAdded: f.added,
      linesDeleted: f.deleted,
      createdAt: l.at,
    };
  }

  async history(projectRef: string, rawPath: string, ref = 'default') {
    const path = normalizeSpecPath(rawPath);
    if (!path) throw svcError('path_denied', '허용되지 않는 경로입니다.');
    const c = await this.refCtx(projectRef, ref);
    const approved = new Set(
      listActiveSpecApprovals(this.o.repo, c.project.id).map((a) => `${a.path}\0${a.blobSha}`),
    );
    const items: SpecRevision[] = [];
    const startDefault = c.ticket ? c.base : c.tip;
    if (c.ticket) {
      const log = await readLog(this.o.git, c.cwd, [
        '--no-merges',
        '--follow',
        `${c.base ?? c.tip}..${c.tip}`,
        '--',
        path,
      ]);
      const oldestFirst = [...log].reverse();
      const baseLog = startDefault
        ? await readLog(this.o.git, c.cwd, ['--first-parent', '--follow', '--diff-merges=first-parent', startDefault, '--', path])
        : [];
      const baseN = baseLog.length;
      oldestFirst.forEach((l, i) => {
        const f = l.files.find((x) => x.path === path) ?? (l.files[0] as LogCommit['files'][number]);
        if (f) items.push(this.toRevision(c.project, approved, l, f, revisionName(baseN, i + 1)));
      });
      items.reverse();
      baseLog.forEach((l, i) => {
        const f = l.files.find((x) => x.path === path) ?? (l.files[0] as LogCommit['files'][number]);
        if (f) items.push(this.toRevision(c.project, approved, l, f, confirmedName(baseLog.length - i)));
      });
    } else if (c.tip) {
      const log = await readLog(this.o.git, c.cwd, ['--first-parent', '--follow', '--diff-merges=first-parent', c.tip, '--', path]);
      log.forEach((l, i) => {
        const f = l.files.find((x) => x.path === path) ?? (l.files[0] as LogCommit['files'][number]);
        if (f) items.push(this.toRevision(c.project, approved, l, f, confirmedName(log.length - i)));
      });
    }
    return { items, nextCursor: null as string | null };
  }

  /** 티켓 상세 "문서 변경" 탭: 하위 티켓 포함(06 7.2절) */
  async ticketChanges(ticketRef: string) {
    const t = findTicketByKeyAnywhere(this.o.repo, ticketRef) ?? getTicket(this.o.repo, ticketRef);
    if (!t) throw svcError('not_found', '티켓을 찾을 수 없습니다.');
    const project = this.o.projects.resolve(t.projectId);
    const approved = new Set(
      listActiveSpecApprovals(this.o.repo, project.id).map((a) => `${a.path}\0${a.blobSha}`),
    );
    const items: SpecRevision[] = [];
    for (const target of [t, ...listSubtasks(this.o.repo, t.id)]) {
      let c: RefCtx;
      try {
        c = await this.refCtx(project.id, target.key);
      } catch {
        continue; // 브랜치가 없는 티켓(취소·삭제)은 건너뛴다
      }
      const log = await this.branchLog(c);
      const baseCounts = (await this.confirmedAt(c.cwd, c.base)).counts;
      const seen = new Map<string, number>();
      const origin = new Map<string, string>();
      for (const l of [...log].reverse()) {
        for (const f of l.files) {
          const from = f.status === 'R' && f.oldPath !== null ? f.oldPath : f.path;
          const n = (seen.get(from) ?? 0) + 1;
          seen.set(f.path, n);
          origin.set(f.path, origin.get(from) ?? from);
          if (from !== f.path) {
            seen.delete(from);
            origin.delete(from);
          }
          items.push(
            this.toRevision(project, approved, l, f, revisionName(baseCounts.get(origin.get(f.path) as string) ?? 0, n)),
          );
        }
      }
    }
    items.sort((a, b) => b.createdAt - a.createdAt);
    return { items, nextCursor: null as string | null };
  }

  // ---- diff ----

  private async fileAt(cwd: string, rev: string, path: string): Promise<string> {
    const spec = `${rev}:${path}`;
    const size = await this.blobSize(cwd, spec);
    if (size === null || size > MAX_SPEC_FILE_BYTES || !path.endsWith('.md')) return '';
    return (await this.blobText(cwd, spec)) ?? '';
  }

  async diff(
    projectRef: string,
    q: { path?: string; from?: string; to?: string; ticket?: string },
  ): Promise<{ files: SpecDiffFile[] }> {
    if (q.ticket !== undefined) {
      const c = await this.refCtx(projectRef, q.ticket);
      const to = q.to !== undefined ? await this.resolveRev(c, q.to) : (c.tip as string);
      if (!c.base) throw svcError('commit_not_found', '분기점을 찾을 수 없습니다.');
      const d = await this.o.git.run(
        c.cwd,
        ['-c', 'core.quotePath=false', 'diff', '--raw', '--numstat', '--no-abbrev', '-M', c.base, to, '--', ...SPEC_PATHSPECS],
        { allowFailure: true },
      );
      const files: SpecDiffFile[] = [];
      for (const f of parseRawNumstat(d.stdout.split('\n'))) {
        if (!normalizeSpecPath(f.path)) continue;
        const oldPath = f.oldPath ?? f.path;
        const oldContent = f.status === 'A' ? '' : await this.fileAt(c.cwd, c.base, oldPath);
        const newContent = f.status === 'D' ? '' : await this.fileAt(c.cwd, to, f.path);
        files.push(buildDiffFile(f.path, f.oldPath, f.status === 'A' ? null : oldPath, oldContent, newContent, f));
      }
      return { files };
    }
    if (q.path === undefined || q.to === undefined) {
      throw svcError('validation_failed', 'path와 to(또는 ticket)가 필요합니다.', {
        details: [{ path: q.path === undefined ? 'path' : 'to', message: '필수' }],
      });
    }
    const path = normalizeSpecPath(q.path);
    if (!path) throw svcError('path_denied', '허용되지 않는 경로입니다.');
    const c = await this.refCtx(projectRef);
    const to = await this.resolveRev(c, q.to);
    let from: string | null;
    if (q.from !== undefined) from = await this.resolveRev(c, q.from);
    else from = await this.tipOf(c.cwd, `${to}^`); // 개정 1건과 그 직전
    const oldContent = from ? await this.fileAt(c.cwd, from, path) : '';
    const newContent = await this.fileAt(c.cwd, to, path);
    const existedBefore = from ? (await this.blobSize(c.cwd, `${from}:${path}`)) !== null : false;
    return {
      files: [buildDiffFile(path, null, existedBefore ? path : null, oldContent, newContent, null)],
    };
  }
}

function buildDiffFile(
  path: string,
  oldPathRename: string | null,
  patchOldPath: string | null,
  oldContent: string,
  newContent: string,
  stat: { added: number; deleted: number } | null,
): SpecDiffFile {
  const patch = unifiedPatch(patchOldPath, path, oldContent, newContent);
  const text = path.endsWith('.md');
  const counts = text
    ? countPatch(patch)
    : { added: stat?.added ?? 0, deleted: stat?.deleted ?? 0 };
  return {
    path,
    oldPath: oldPathRename,
    oldContent,
    newContent,
    patch,
    linesAdded: counts.added,
    linesDeleted: counts.deleted,
  };
}

function countPatch(patch: string): { added: number; deleted: number } {
  const ops = patch
    .split('\n')
    .filter((l) => !l.startsWith('+++') && !l.startsWith('---') && !l.startsWith('@@'))
    .map((l) => ({ t: l.startsWith('+') ? 'add' : l.startsWith('-') ? 'del' : 'eq', line: l }) as const);
  return countChanges(ops);
}

/** commit 제목에서 `type(scope): `와 끝의 `[티켓키]`를 떼어 변경 요약만 남긴다 */
export function summaryOf(subject: string): string {
  return subject
    .replace(/^[a-z]+(\([^)]*\))?!?:\s*/, '')
    .replace(/\s*\[[A-Za-z0-9_-]+\]\s*$/, '')
    .trim();
}
