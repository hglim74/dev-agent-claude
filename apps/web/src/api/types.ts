import type {
  ApplyState,
  BlockedBy,
  Grade,
  HoldReason,
  Origin,
  Persona,
  Priority,
  Resolution,
  TicketAction,
  TicketStatus,
  TicketType,
  WaitingFor,
} from '@devserver/shared';

// 이 단계에서 쓰는 API 응답 모양(12절). 이후 화면 단계에서 필요한 만큼 늘린다.

export interface SessionUser {
  id: string;
  username: string;
  role: 'admin';
}

export interface SessionInfo {
  user: SessionUser;
  csrfToken: string;
  /** 재인증 유효 시각(ms epoch). 없으면 null */
  reauthUntil: number | null;
}

export interface LoginChallenge {
  next: 'totp' | 'totp_enroll';
  challengeToken: string;
  expiresAt: number;
}

export interface TotpEnrollment {
  secret: string;
  otpauthUri: string;
}

export interface TotpVerifyResult {
  user: SessionUser;
  csrfToken: string;
  recoveryCodes: string[] | null;
}

export interface ProjectSummary {
  id: string;
  slug: string;
  name: string;
  status?: string;
  isSystem?: boolean;
}

export interface InboxSummary {
  count: number;
}

export interface NotificationsSummary {
  unreadCount: number;
}

export interface SystemStatus {
  dispatchPaused: boolean;
  aiBlocked: { reason: string; since: number } | null;
  limit: { resumeAt: number; detectedAt: number } | null;
  resourcePaused: number;
  disk: { freeBytes: number; blocked: boolean };
  /** 운영 반영 중이면 true(21절). 서버가 보내지 않으면 undefined */
  applying?: boolean;
}

// ── 티켓(12 2절) ─────────────────────────────────────────────

export interface TicketSummary {
  id: string;
  projectId: string;
  number: number;
  key: string;
  type: TicketType;
  title: string;
  status: TicketStatus;
  waitingFor: WaitingFor;
  holdReason: HoldReason | null;
  waitingSinceAt: number | null;
  priority: Priority;
  labels: string[];
  parentId: string | null;
  planOrder: number | null;
  running: boolean;
  progress: { done: number; total: number } | null;
  origin: Origin;
  persona: Persona | null;
  activePersona: Persona | null;
  grade: Grade | null;
  applyState: ApplyState | null;
  blockedBy: BlockedBy | null;
  createdAt: number;
  updatedAt: number;
  completedAt: number | null;
  etag: string;
}

export interface TicketRef {
  id: string;
  key: string;
  title: string;
  status: TicketStatus;
}

export interface Attachment {
  id: string;
  ticketId: string;
  commentId: string | null;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
  deletedAt: number | null;
  createdAt: number;
}

export interface DecisionOption {
  no: number;
  text: string;
  recommended: boolean;
}

export interface DecisionRequest {
  id: string;
  ticketId: string;
  questionCommentId: string;
  answerCommentId: string | null;
  mode: 'ask' | 'pause';
  stage: string;
  summary: string;
  options: DecisionOption[];
  state: 'open' | 'answered' | 'expired';
  selectedOption: number | null;
  answeredAt: number | null;
  createdAt: number;
}

export interface Approval {
  id: string;
  ticketId: string;
  kind: 'spec' | 'release' | 'apply';
  state: 'pending' | 'approved' | 'rejected' | 'expired';
  requestCommentId: string;
  commitSha: string;
  documents: { path: string; blobSha: string | null }[];
  unresolvedCommentCount: number;
}

export interface ResourcePause {
  cause: 'memory' | 'memory_emergency' | 'load' | 'disk';
  detail: { value: number; threshold: number } | null;
  stage: 'claude' | 'verify' | 'command';
  pausedAt: number;
}

export interface IncidentInfo {
  severity: string;
  importance: string;
  grade: Grade;
  applyState: ApplyState | null;
  occurrenceCount: number;
  lastOccurredAt: number | null;
  ackedAt: number | null;
  nextRealertAt: number | null;
}

export interface Ticket extends TicketSummary {
  description: string;
  resolution: Resolution | null;
  stopAfterPlan: boolean;
  alwaysApproveSpec: boolean;
  dependsOn: TicketRef[];
  relates: TicketRef[];
  childWaiting: boolean;
  attachments: Attachment[];
  openDecision: DecisionRequest | null;
  pendingApproval: Approval | null;
  queue: {
    jobId: string;
    state: string;
    blockedBy: BlockedBy | null;
    blockedDetail: string | null;
  } | null;
  pause: ResourcePause | null;
  changeFiles: string[] | null;
  incident: IncidentInfo | null;
  allowedActions: TicketAction[];
}

export interface TicketComment {
  id: string;
  ticketId: string;
  author: 'admin' | 'ai' | 'system';
  kind:
    | 'note'
    | 'progress'
    | 'question'
    | 'answer'
    | 'approval_request'
    | 'approval'
    | 'rejection'
    | 'error';
  body: string;
  source: 'web' | 'server';
  runId: string | null;
  persona: Persona | null;
  editedAt: number | null;
  deletedAt: number | null;
  createdAt: number;
  attachments: Attachment[];
  decisionRequestId: string | null;
  etag: string;
}

export interface Page<T> {
  items: T[];
  nextCursor: string | null;
  totalCount?: number;
}

export interface BoardColumn {
  column: string;
  statuses: string[];
  items: TicketSummary[];
}

export interface CancelPreview {
  cancelable: boolean;
  blockReason: string | null;
  subtaskCount: number;
  branches: string[] | number;
  uncommittedCount: number;
}
