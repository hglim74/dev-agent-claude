import type {
  MeetingRoom as SharedMeetingRoom,
  MeetingSummary as SharedMeetingSummary,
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
  TicketMeetingSource,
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
  /** 미팅 action item에서 만든 티켓이면 출처(04 2.7절) */
  meeting?: TicketMeetingSource | null;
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

// ── 대시보드·응답 대기·실행 로그(12 11절, Step 32) ──────────────────

export interface DashboardData {
  waiting: { count: number; longestSinceAt: number | null };
  running: { ticketKey: string; runId: string; persona: Persona | null; startedAt: number }[];
  slots: { ai: { running: number; max: number }; build: { running: number; max: number } };
  resourcePaused: { ticketKey: string; cause: string; pausedAt: number | null }[];
  resources: {
    availableGiB: number | null;
    load: number | null;
    diskFreeGb: number | null;
    diskBlocked: boolean;
  } | null;
  cleanupCandidates: { count: number; totalBytes: number } | null;
  selfHeal: {
    openByGrade: Record<string, number>;
    approvalWaiting: number;
    autoApplied7d: number;
    rolledBack7d: number;
  } | null;
  queued: number;
  queuedByReason: Record<string, number>;
  limit: { resumeAt: number; detectedAt: number } | null;
  byColumn: Record<string, number>;
  openByPriority: Record<string, number>;
  throughput: { days7: number; days30: number };
  avgLeadTimeMs: number | null;
  runSuccessRate7d: number | null;
  failed: TicketSummary[];
  costUsd30d: number | null;
  projects:
    | {
        id: string;
        slug: string;
        name: string;
        status: string;
        openTicketCount: number;
        waitingCount: number;
        runningCount: number;
        lastActivityAt: number;
      }[]
    | null;
  recentComments: TicketComment[];
}

export interface ProjectCheck {
  ok: boolean;
  warnings: string[];
}

export interface ProjectDetail extends ProjectSummary {
  status: string;
  remoteConnected: boolean;
  checkResult: ProjectCheck | null;
}

export interface InboxItem {
  ticket: TicketSummary;
  projectName: string;
  requestSummary: string;
  decision: DecisionRequest | null;
  approval: Approval | null;
  errorCommentId: string | null;
}

export interface AnswerResult {
  accepted: boolean;
  requiresResume?: boolean;
}

export interface RunRecord {
  id: string;
  /** 목록·상세 응답에만 있다 */
  ticketKey?: string | null;
  jobId: string;
  projectId: string;
  ticketId: string;
  sessionId: string | null;
  attemptNo: number;
  status: string;
  interruptReason: string | null;
  persona: Persona | null;
  model: string | null;
  exitCode: number | null;
  verifyExitCode: number | null;
  turns: number | null;
  costUsd: number | null;
  headBefore: string | null;
  headAfter: string | null;
  failureSummary: string | null;
  startedAt: number;
  endedAt: number | null;
}

export interface CommandRunRecord {
  id: string;
  jobId: string;
  runId: string | null;
  kind: string;
  command: string;
  status: string;
  interruptReason: string | null;
  exitCode: number | null;
  startedAt: number;
  endedAt: number | null;
}

export interface RunDetail {
  run: RunRecord;
  config: unknown;
  input: unknown;
  commandRuns: CommandRunRecord[];
}

export type LogEntryKind = 'text' | 'tool' | 'tool_result' | 'stderr' | 'output' | 'system';

export interface LogEntry {
  at: number;
  kind: LogEntryKind;
  text: string;
  toolName: string | null;
  truncated: boolean;
}

export interface AuditLogRecord {
  id: string;
  actorType: string;
  actorId: string | null;
  action: string;
  targetType: string | null;
  targetId: string | null;
  projectId: string | null;
  before: unknown;
  after: unknown;
  result: string;
  ip: string | null;
  createdAt: number;
}

export interface DeliveryRecord {
  id: string;
  notificationId: string;
  channel: string;
  state: string;
  attemptCount: number;
  lastError: string | null;
  sentAt: number | null;
}

// ───────── 프로젝트·온보딩·import·설정 (12 4.1~4.4절) ─────────

export interface ProjectFull {
  id: string;
  slug: string;
  ticketPrefix: string;
  name: string;
  description: string;
  stack: 'flutter' | 'android' | 'node' | 'other';
  folderPath: string;
  status: 'setup' | 'active' | 'archived' | 'deleted';
  createdVia: 'onboarding' | 'import' | 'system';
  isSystem: boolean;
  originUrl: string | null;
  githubOwner: string | null;
  githubRepo: string | null;
  remoteConnected: boolean;
  openTicketCount: number;
  waitingCount: number;
  lastActivityAt: number;
  checkResult: {
    folderExists: boolean;
    isGitRepo: boolean;
    defaultBranch: string | null;
    origin: string | null;
    uncommittedCount: number;
    scriptLocked: boolean;
    ok: boolean;
    warnings: string[];
  } | null;
  checkedAt: number | null;
  archivedAt: number | null;
  createdAt: number;
  updatedAt: number;
  etag: string;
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

/** 삭제·마법사 취소의 대상별 결과 */
export interface TargetResult {
  target: 'registration' | 'folder' | 'repo';
  ok: boolean;
  message: string;
  manualUrl: string | null;
}

export type WizardStepState = 'pending' | 'running' | 'done' | 'failed' | 'skipped';

export interface WizardStep {
  stepKey: string;
  state: WizardStepState;
  input: unknown;
  result: unknown;
  error: string | null;
  updatedAt: number;
}

export interface WizardView {
  mode: 'onboarding' | 'import';
  steps: WizardStep[];
  toolWarnings: string[];
  setupTicketId: string | null;
  supplement?: { result: unknown };
}

export interface WizardStartResult {
  project: ProjectFull;
  setupTicket: { id: string; key: string };
  steps: WizardStep[];
}

export interface WizardPreview {
  files: { path: string; action: 'create' | 'append'; content: string }[];
  commitFiles: string[];
  warnings: string[];
}

export interface WizardCancelPreview {
  artifacts: { kind: string; ref: string; willRevert: boolean; reason: string }[];
}

export interface ImportDetectResult {
  path: string;
  detected: {
    git: { isRepo: boolean; hasCommit: boolean; toplevel: string | null } | null;
    originUrl: string | null;
    github: { owner: string; repo: string } | null;
    defaultBranch: string | null;
    workingState: {
      uncommittedCount: number;
      currentBranch: string | null;
      branches: string[];
      worktrees: string[];
    } | null;
    stack: ProjectFull['stack'] | null;
    commands: Record<string, string> | null;
    appId: string | null;
    version: string | null;
    claudeMd: { exists: boolean; lines: number } | null;
    spec: { docCount: number; planDone: number; planOpen: number } | null;
    plan: { done: number; open: number } | null;
    decisions: boolean | null;
    tasks: { open: number; inProgress: number; close: number } | null;
    runningScripts: string[] | null;
  };
  errors: { item: string; reason: string }[];
  suggested: { name: string; slug: string; ticketPrefix: string };
}

export interface DirectoryListing {
  path: string;
  parent: string | null;
  entries: { name: string; path: string; isGitRepo: boolean; registeredProjectId: string | null }[];
}

export type SettingSource = 'default' | 'global' | 'project' | 'ticket';

export interface SettingItem {
  key: string;
  value: unknown;
  source: SettingSource;
  inheritedValue: unknown;
  overridable: boolean;
  applies: string;
  requiresReauth: boolean;
  locked: boolean;
}

export interface SecretStatus {
  name: string;
  configured: boolean;
  storage: string | null;
  certSha256: string | null;
  updatedAt: number | null;
}

// ── 알림·계정·시스템·자원·디스크 정리(12 11절) ───────────────

export interface NotificationItem {
  id: string;
  event: string;
  projectId: string | null;
  ticketId: string | null;
  ticketKey: string | null;
  commentId: string | null;
  title: string;
  link: string;
  readAt: number | null;
  createdAt: number;
}

export interface PushSubscriptionItem {
  id: string;
  deviceLabel: string | null;
  createdAt: number;
  lastSuccessAt: number | null;
}

export interface AuthSession {
  id: string;
  userAgent: string | null;
  ip: string | null;
  createdAt: number;
  lastSeenAt: number;
  expiresAt: number;
  current: boolean;
}

export type HelperState = 'ok' | 'not_installed' | 'error';

export interface SystemStatusFull extends SystemStatus {
  aiBlocked: { reason: string; since: number } | null;
  running: { ai: number; build: number };
  max: { ai: number; build: number };
  queued: number;
  tools: { name: string; ok: boolean; version?: string | null; message?: string | null }[];
  helpers: { rootd: HelperState; updater: HelperState; monitor: HelperState };
  version: { tag: string | null; commit: string | null };
  warnings: { code: string; message: string }[];
  lastBackup: { at: number; ok: boolean; sizeBytes: number } | null;
  checkedAt: number | null;
}

export interface ResourceSnapshot {
  sampledAt: number | null;
  memory: {
    availableGiB: number | null;
    effectiveGiB: number | null;
    assign: number;
    pause: number;
    emergency: number;
    resume: number;
  };
  load: { value: number | null; cpuCount: number; assign: number; pause: number; resume: number };
  disk: { freeGb: number | null; blocked: boolean; assign: number; pause: number; resume: number };
  slots: { ai: { running: number; max: number }; build: { running: number; max: number } };
  paused: {
    ticketKey: string;
    jobId: string;
    ticketId: string;
    pause: {
      cause: string | null;
      detail: { value: number; threshold: number } | null;
      stage: string | null;
      pausedAt: number | null;
      pauseCount: number;
      promotedAt: number | null;
    };
  }[];
  queuedByReason: Record<string, number>;
}

export interface CleanupRunRecord {
  id: string;
  triggerKind: string;
  autoDelete: boolean;
  startFreeGb: number | null;
  endFreeGb: number | null;
  targetGb: number | null;
  freedBytes: number;
  result: string | null;
  scannedAt: number | null;
  scanPartial: boolean;
  startedAt: number;
  endedAt: number | null;
}

export interface CleanupItemRecord {
  id: string;
  runId: string;
  rule: string;
  path: string;
  projectId: string | null;
  sizeBytes: number;
  modifiedAt: number | null;
  inode: number | null;
  state: string;
  reason: string | null;
  approvedBy: string | null;
  approvedAt: number | null;
  removable: boolean;
  impact: string;
}

export interface CleanupStatus {
  freeGb: number | null;
  startGb: number;
  targetGb: number;
  autoDelete: boolean;
  currentRun: CleanupRunRecord | null;
  lastRun: CleanupRunRecord | null;
  nextAutoAt: number | null;
  candidates: { count: number; totalBytes: number; scannedAt: number | null; partial: boolean };
  rootd: HelperState | string;
}

export interface CleanupCandidates {
  runId: string | null;
  scannedAt: number | null;
  expiresAt: number | null;
  partial: boolean;
  items: CleanupItemRecord[];
}

export interface CleanupPreview {
  computedAt: number;
  estimatedBytes: number;
  items: {
    rule: string;
    path: string;
    projectId: string | null;
    sizeBytes: number;
    willDelete: boolean;
    skipReason: string | null;
  }[];
}

// ── 자가 장애·운영 반영(12 11.6절) ───────────────────────────

export type UpdaterState = 'ok' | 'not_installed' | 'error';

export interface SelfHealStatus {
  enabled: boolean;
  autoApply: boolean;
  updater: UpdaterState;
  version: { tag: string; commit: string | null };
  systemProjectStatus: string | null;
  openByGrade: Record<string, number>;
  approvalWaiting: number;
  suppressed24h: number;
  currentUpdate: {
    id: string;
    ticketId: string | null;
    fromCommitSha: string;
    toCommitSha: string;
    tagName: string | null;
    mode: 'auto' | 'approved';
    step: number;
    requestedAt: number;
  } | null;
}

export interface IncidentRecord {
  id: string;
  fingerprint: string;
  detector: string;
  errorClass: string;
  message: string;
  severity: string;
  importance: string;
  disposition: string;
  ticketId: string | null;
  ticketKey: string | null;
  occurredAt: number;
}

export interface SelfUpdateRecord {
  id: string;
  ticketId: string | null;
  ticketKey: string | null;
  fromCommitSha: string;
  toCommitSha: string;
  tagName: string | null;
  mode: 'auto' | 'approved';
  step: number;
  result: 'applied' | 'rolled_back' | 'failed' | 'returned' | null;
  failureSummary: string | null;
  hasMigration: boolean;
  waitRetryCount: number;
  requestedAt: number;
  switchedAt: number | null;
  endedAt: number | null;
}

export interface ApplyCommit {
  sha: string;
  ticketKey: string | null;
  isMerge: boolean;
  subject: string;
  committedAt: number;
}

export interface ApplyView {
  applyState: string;
  approval: (Approval & { baseCommitSha?: string | null; criteria?: string[] | null }) | null;
  fromCommitSha: string;
  toCommitSha: string;
  conditions: { id: string; passed: boolean; detail: string }[];
  commits: ApplyCommit[];
  hasMigration: boolean;
  protectedFiles: string[];
  updater: UpdaterState;
  updates: SelfUpdateRecord[];
}

export interface ApplyDiff {
  files: {
    path: string;
    oldPath: string | null;
    patch: string;
    linesAdded: number;
    linesDeleted: number;
    protectedArea: string | null;
  }[];
  truncated: boolean;
}

// ───────── 릴리즈(12 9절, 13 5.15절) ─────────

export type ReleaseTrack = 'internal' | 'alpha' | 'beta' | 'production';

export interface ReleaseManualStep {
  id: string;
  guideId: string;
  instructions: string;
  verifyHint: string;
  completedAt: number | null;
  completedBy: string | null;
  createdAt: number;
}

export interface Release {
  ticketId: string;
  projectId: string;
  attemptNo: number;
  deployTarget: 'none' | 'google_play';
  track: ReleaseTrack | null;
  versionName: string | null;
  versionCode: number | null;
  /** 0 초과 1 이하 */
  requestedUserFraction: number | null;
  releaseNotes: Record<string, string> | null;
  tagName: string | null;
  tagCommitSha: string | null;
  tagPushedAt: number | null;
  artifact: {
    fileName: string;
    sizeBytes: number;
    sha256: string;
    certSha256: string | null;
    expired: boolean;
  } | null;
  deployState: 'not_started' | 'uploading' | 'uploaded' | 'verified' | 'skipped' | 'unknown';
  userFraction: number | null;
  rolloutStatus: 'draft' | 'inProgress' | 'halted' | 'completed' | null;
  verifiedAt: number | null;
  updatedAt: number;
  manualSteps: ReleaseManualStep[];
}

export interface ReleaseDefaults {
  deployTarget: 'none' | 'google_play';
  currentVersion: { versionName: string; versionCode: number | null } | null;
  versionName: string | null;
  versionCode: number | null;
  remoteVersionChecked: boolean;
  track: ReleaseTrack | null;
  releaseNotes: Record<string, string> | null;
  buildFiles: { changed: string[]; digest: string };
  openReleaseTicketKey: string | null;
}

export interface ReleaseRollout {
  track: string;
  versionCode: number;
  status: 'draft' | 'inProgress' | 'halted' | 'completed';
  userFraction: number | null;
  checkedAt: number;
}

export type RolloutAction = 'increase' | 'halt' | 'resume' | 'complete';

// ---- 미팅룸(12 미팅 API) ----

export type {
  ApproveItemsResponse,
  ItemResult,
  MeetingActionItem,
  MeetingMessage,
  MeetingRoom,
  MeetingSummary,
  SendMeetingMessageResponse,
} from '@devserver/shared';

export interface MeetingRoomList {
  items: SharedMeetingRoom[];
  limits: {
    openRooms: { count: number; max: number };
    totalRooms: { count: number; max: number };
  };
}

/** 정리본 조회 응답의 결정·미해결 항목(서버가 저장한 줄 단위 값, 본문만 쓴다) */
export interface MeetingSummaryView extends Omit<SharedMeetingSummary, 'decisions' | 'openIssues'> {
  decisions: { text?: string }[];
  openIssues: { text?: string }[];
}
