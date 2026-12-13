import type { SPEC_APPROVAL_STATUSES, SPEC_CATEGORIES } from '@devserver/shared';

// 12 8.1절 응답 형식.

export type SpecDocumentCategory = (typeof SPEC_CATEGORIES)[number];
export type SpecApprovalStatus = (typeof SPEC_APPROVAL_STATUSES)[number];
export type SpecRevisionAction =
  | 'write'
  | 'cross-check'
  | 'optimize'
  | 'implement'
  | 'edit'
  | 'restore'
  | 'external';

export interface SpecDocument {
  path: string;
  category: SpecDocumentCategory;
  title: string | null;
  blobSha: string | null;
  /** `v3` 또는 `v3+2` */
  version: string;
  /** 티켓 브랜치를 볼 때, 분기 후 기본 브랜치가 더 나아갔으면 그 확정 버전(`v4`) */
  defaultVersion: string | null;
  approvalStatus: SpecApprovalStatus | null;
  revisingTicketKeys: string[];
  hasUncommitted: boolean;
  deletedAt: number | null;
  updatedAt: number;
}

export interface SpecRevision {
  commitSha: string;
  path: string;
  previousPath: string | null;
  version: string;
  action: SpecRevisionAction | null;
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
