import type { GitCli } from '../../adapters/git/git-cli.js';
import type { RepoDeps } from '../../db/repos/deps.js';
import {
  addSpecApproval,
  createApproval,
  createComment,
  listApprovalDocuments,
  listLiveSpecApprovals,
  supersedeSpecApprovals,
  type ApprovalRow,
  type SpecApprovalRow,
  type TicketRow,
} from '../../db/repos/index.js';
import { describeCriteria, type ApcId } from './approval-judge.js';

// 06 8절(FR-SPEC-11): 승인 상태는 파일이 아니라 "경로 + blob 해시" 내용에 대한 기록이다.
// 이 모듈은 승인 요청 대상 계산, 요청 생성, 승인 시 기록, 재승인·승계, 무효화를 맡는다.
// 승인 필수 지점(05 9절) 판정과 전이는 상태 머신·`DialogService`가 한다.

export interface SpecApprovalTarget {
  path: string;
  /** 삭제된 문서는 null */
  blobSha: string | null;
}

/** 승인 판정에서 제외하는 파일(06 8.3절) */
function isExcludedFromApproval(p: string): boolean {
  return p === 'spec/README.md';
}

/** 티켓 브랜치가 기본 브랜치 대비 바꾼 `spec/` 문서와 그 내용(blob). 승인 요청에 담긴다. */
export async function collectSpecTargets(
  git: GitCli,
  cwd: string,
  defaultBranch: string,
): Promise<{ commitSha: string; baseCommitSha: string | null; targets: SpecApprovalTarget[] }> {
  const head = (await git.run(cwd, ['rev-parse', 'HEAD'])).stdout.trim();
  const base =
    (
      await git.run(cwd, ['rev-parse', '--verify', defaultBranch], { allowFailure: true })
    ).stdout.trim() || null;
  const range = base ? [`${base}...HEAD`] : ['HEAD'];
  const diff = await git.run(
    cwd,
    ['diff', '--name-status', '--no-renames', '-z', ...range, '--', 'spec/'],
    { allowFailure: true },
  );
  const parts = diff.stdout.split('\0').filter((s) => s !== '');
  const targets: SpecApprovalTarget[] = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const status = parts[i] as string;
    const p = parts[i + 1] as string;
    if (isExcludedFromApproval(p) || !p.endsWith('.md')) continue;
    if (status.startsWith('D')) {
      targets.push({ path: p, blobSha: null });
      continue;
    }
    const blob = (
      await git.run(cwd, ['rev-parse', `HEAD:${p}`], { allowFailure: true })
    ).stdout.trim();
    targets.push({ path: p, blobSha: blob || null });
  }
  targets.sort((a, b) => a.path.localeCompare(b.path));
  return { commitSha: head, baseCommitSha: base, targets };
}

/** spec 승인 요청(코멘트 + `approvals` + 대상 문서)을 만든다. 트랜잭션 안에서 부른다. */
export function createSpecApprovalRequest(
  r: RepoDeps,
  ticket: Pick<TicketRow, 'id' | 'key'>,
  input: {
    commitSha: string;
    targets: readonly SpecApprovalTarget[];
    returnStatus?: ApprovalRow['returnStatus'];
    runId?: string | null;
    /** 05 9.2절: 해당한 조건부 승인 기준 ID */
    criteria?: readonly ApcId[];
  },
): ApprovalRow {
  const list = input.targets.map((t) => `- ${t.path}${t.blobSha === null ? ' (삭제)' : ''}`);
  const body = [
    `spec 승인을 요청합니다(${input.commitSha.slice(0, 8)}).`,
    input.targets.length > 0 ? `대상 문서 ${input.targets.length}개:` : '대상 문서가 없습니다.',
    ...list,
    ...(input.criteria && input.criteria.length > 0
      ? [`승인이 필요한 이유: ${describeCriteria(input.criteria)}`]
      : []),
  ].join('\n');
  const { comment } = createComment(r, {
    ticketId: ticket.id,
    author: 'system',
    kind: 'approval_request',
    body,
    source: 'server',
    runId: input.runId ?? null,
    meta: {
      approvalKind: 'spec',
      commitSha: input.commitSha,
      paths: input.targets.map((t) => t.path),
      ...(input.criteria && input.criteria.length > 0 ? { criteria: [...input.criteria] } : {}),
    },
  });
  return createApproval(r, {
    ticketId: ticket.id,
    kind: 'spec',
    requestCommentId: comment.id,
    commitSha: input.commitSha,
    ...(input.returnStatus ? { returnStatus: input.returnStatus } : {}),
    documents: input.targets.map((t) => ({ path: t.path, blobSha: t.blobSha })),
  });
}

/**
 * 티켓의 "승인"(8.2절): 요청에 담긴 모든 문서의 그 내용을 `approved`로 기록한다.
 * 삭제 문서는 기록할 내용이 없어 건너뛰고, 같은 경로의 이전 내용 승인 기록은 무효화하지 않는다
 * (무효화는 기본 브랜치의 내용이 바뀌는 머지 시점이다, 8.4절).
 */
export function recordSpecApprovals(
  r: RepoDeps,
  approval: Pick<ApprovalRow, 'id' | 'ticketId' | 'commitSha'>,
  projectId: string,
  approvedBy: string | null,
): SpecApprovalRow[] {
  const out: SpecApprovalRow[] = [];
  for (const d of listApprovalDocuments(r, approval.id)) {
    if (d.blobSha === null) continue;
    const dup = listLiveSpecApprovals(r, projectId, d.path).find(
      (a) => a.blobSha === d.blobSha && a.ticketId === approval.ticketId,
    );
    if (dup) {
      out.push(dup);
      continue;
    }
    out.push(
      addSpecApproval(r, {
        projectId,
        path: d.path,
        blobSha: d.blobSha,
        commitSha: approval.commitSha,
        basis: 'ticket',
        reason: null,
        approvalId: approval.id,
        ticketId: approval.ticketId,
        approvedBy,
      }),
    );
  }
  return out;
}

/** 이 내용(blob)에 유효한 승인 기록이 있는가 */
export function isBlobApproved(
  r: RepoDeps,
  projectId: string,
  path: string,
  blobSha: string,
): boolean {
  return listLiveSpecApprovals(r, projectId, path).some((a) => a.blobSha === blobSha);
}

/**
 * 승인 불필요 변경의 승인 승계(8.2절): 직전 내용이 `approved`였을 때만 새 내용에 `inherited` 기록을 만든다.
 * 직전 내용이 승인 상태가 아니면 이어받지 않고 null.
 */
export function inheritSpecApproval(
  r: RepoDeps,
  input: {
    projectId: string;
    path: string;
    previousBlobSha: string | null;
    blobSha: string;
    commitSha: string;
    ticketId: string | null;
    reason: string;
  },
): SpecApprovalRow | null {
  if (!input.previousBlobSha) return null;
  if (!isBlobApproved(r, input.projectId, input.path, input.previousBlobSha)) return null;
  if (isBlobApproved(r, input.projectId, input.path, input.blobSha)) {
    return (
      listLiveSpecApprovals(r, input.projectId, input.path).find(
        (a) => a.blobSha === input.blobSha,
      ) ?? null
    );
  }
  return addSpecApproval(r, {
    projectId: input.projectId,
    path: input.path,
    blobSha: input.blobSha,
    commitSha: input.commitSha,
    basis: 'inherited',
    reason: input.reason,
    approvalId: null,
    ticketId: input.ticketId,
    approvedBy: null,
  });
}

/** 기본 브랜치의 문서 내용이 바뀌었을 때 이전 blob의 기록을 무효화한다(8.4절 첫 줄). */
export function supersedeOnDefaultChange(
  r: RepoDeps,
  projectId: string,
  path: string,
  newBlobSha: string | null,
): number {
  return supersedeSpecApprovals(r, projectId, path, newBlobSha);
}
