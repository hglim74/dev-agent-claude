// 12 8절 응답 형식과 화면이 쓰는 순수 도우미(S-09, S-14~16).

export type SpecApprovalStatus = 'draft' | 'in_review' | 'approved' | 'deprecated';

export interface SpecDocument {
  path: string;
  category: 'spec' | 'index' | 'guide' | 'decisions' | 'asset';
  title: string | null;
  blobSha: string | null;
  version: string;
  defaultVersion: string | null;
  approvalStatus: SpecApprovalStatus | null;
  revisingTicketKeys: string[];
  hasUncommitted: boolean;
  deletedAt: number | null;
  updatedAt: number;
}

export interface SpecTree {
  headCommit: string | null;
  syncedAt: number | null;
  syncError: string | null;
  items: SpecDocument[];
}

export interface SpecAnchor {
  commentId: string;
  ticketKey: string;
  body: string;
  path: string;
  commitSha: string;
  heading: string | null;
  lineStart: number | null;
  lineEnd: number | null;
  quote: string | null;
  resolvedAt: number | null;
  stale: boolean;
  createdAt: number;
}

export interface TocEntry {
  level: number;
  text: string;
  id: string;
}

export interface SpecFile {
  document: SpecDocument;
  content: string;
  commitSha: string;
  editable: boolean;
  notEditableReason: string | null;
  anchors: SpecAnchor[];
  rendered?: { html: string; toc: TocEntry[]; brokenLinks: string[] };
}

export interface SpecRevision {
  commitSha: string;
  path: string;
  previousPath: string | null;
  version: string;
  action: string | null;
  summary: string;
  author: 'ai' | 'admin' | 'external';
  ticketKey: string | null;
  runId: string | null;
  approvalStatus: SpecApprovalStatus | null;
  linesAdded: number;
  linesDeleted: number;
  createdAt: number;
}

export interface SpecDiffFile {
  path: string;
  oldPath: string | null;
  oldContent: string;
  newContent: string;
  patch: string;
  linesAdded: number;
  linesDeleted: number;
}

export interface EditResult {
  commitSha: string;
  blobSha: string | null;
  version: string;
  expiredApprovalId: string | null;
  newApprovalId: string | null;
}

/** 트리 항목을 "spec"과 "가이드·결정" 두 묶음으로 나눈다(06 4.1절). */
export function groupTree(items: readonly SpecDocument[]): {
  spec: SpecDocument[];
  guide: SpecDocument[];
} {
  const spec: SpecDocument[] = [];
  const guide: SpecDocument[] = [];
  for (const d of items)
    (d.category === 'guide' || d.category === 'decisions' ? guide : spec).push(d);
  return { spec, guide };
}

/** 처음에 여는 문서: `spec/README.md`가 있으면 그것, 없으면 첫 문서 */
export function defaultDocument(items: readonly SpecDocument[]): string | null {
  const live = items.filter((d) => d.deletedAt === null);
  return live.find((d) => d.path === 'spec/README.md')?.path ?? live[0]?.path ?? null;
}

export type PatchLineKind = 'add' | 'del' | 'ctx' | 'hunk' | 'meta';
export interface PatchLine {
  kind: PatchLineKind;
  text: string;
  oldNo: number | null;
  newNo: number | null;
}

/** 통합 diff 본문을 줄 단위로 나눈다(줄 번호 포함). */
export function parsePatch(patch: string): PatchLine[] {
  const out: PatchLine[] = [];
  let o = 0;
  let n = 0;
  for (const line of patch.split('\n')) {
    if (line === '') continue;
    const h = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (h) {
      o = Number(h[1]);
      n = Number(h[2]);
      out.push({ kind: 'hunk', text: line, oldNo: null, newNo: null });
    } else if (line.startsWith('---') || line.startsWith('+++') || line.startsWith('diff ')) {
      out.push({ kind: 'meta', text: line, oldNo: null, newNo: null });
    } else if (line.startsWith('+')) {
      out.push({ kind: 'add', text: line.slice(1), oldNo: null, newNo: n++ });
    } else if (line.startsWith('-')) {
      out.push({ kind: 'del', text: line.slice(1), oldNo: o++, newNo: null });
    } else if (line.startsWith('\\')) {
      out.push({ kind: 'meta', text: line, oldNo: null, newNo: null });
    } else {
      out.push({
        kind: 'ctx',
        text: line.startsWith(' ') ? line.slice(1) : line,
        oldNo: o++,
        newNo: n++,
      });
    }
  }
  return out;
}

/** 좌우 보기: 삭제·추가 줄을 같은 위치에 나란히 놓는다. */
export function splitRows(
  lines: readonly PatchLine[],
): Array<{ left: PatchLine | null; right: PatchLine | null }> {
  const rows: Array<{ left: PatchLine | null; right: PatchLine | null }> = [];
  let dels: PatchLine[] = [];
  let adds: PatchLine[] = [];
  const flush = (): void => {
    const n = Math.max(dels.length, adds.length);
    for (let i = 0; i < n; i++) rows.push({ left: dels[i] ?? null, right: adds[i] ?? null });
    dels = [];
    adds = [];
  };
  for (const l of lines) {
    if (l.kind === 'del') dels.push(l);
    else if (l.kind === 'add') adds.push(l);
    else {
      flush();
      if (l.kind === 'meta') continue;
      rows.push({ left: l, right: l });
    }
  }
  flush();
  return rows;
}

/** "수정 요청" 티켓 작성 화면의 경로(06 4.3절): 문서 경로와 선택한 문장 인용을 설명에 채운다. */
export function changeRequestLink(slug: string, path: string, quote?: string): string {
  const desc = [
    `수정 대상 문서: \`${path}\``,
    quote ? `\n> ${quote.replace(/\n/g, '\n> ')}\n` : '',
    '\n수정 내용:\n',
  ]
    .join('\n')
    .trim();
  const q = new URLSearchParams({ type: 'issue', title: `${path} 수정 요청`, description: desc });
  return `/p/${encodeURIComponent(slug)}/tickets/new?${q.toString()}`;
}

/** "복원 요청"(06 6.3절): 경로, 버전, commit 해시를 채운다. */
export function restoreRequestLink(
  slug: string,
  path: string,
  version: string,
  sha: string,
): string {
  const desc = `복원 대상 문서: \`${path}\`\n복원할 버전: ${version}\ncommit: ${sha}\n`;
  const q = new URLSearchParams({
    type: 'issue',
    title: `${path} ${version} 복원 요청`,
    description: desc,
  });
  return `/p/${encodeURIComponent(slug)}/tickets/new?${q.toString()}`;
}

export function specUrl(slug: string, o: { ref?: string; path?: string }): string {
  const q = new URLSearchParams();
  if (o.ref && o.ref !== 'default') q.set('ref', o.ref);
  if (o.path) q.set('path', o.path);
  const s = q.toString();
  return `/p/${encodeURIComponent(slug)}/spec${s ? `?${s}` : ''}`;
}

/** 한 번 접힌 diff 파일의 요약 수치 */
export function diffTotals(files: readonly SpecDiffFile[]): { added: number; deleted: number } {
  return files.reduce(
    (a, f) => ({ added: a.added + f.linesAdded, deleted: a.deleted + f.linesDeleted }),
    { added: 0, deleted: 0 },
  );
}
