// 05 2절·04 4.2절·07 3.12절: 티켓 상태·대기 사유·보류 사유·칸반 열 매핑의 단일 정의.
// 서버·웹·DB CHECK가 같은 목록을 쓴다.

export const TICKET_STATUSES = [
  'open',
  'analyzing',
  'spec_writing',
  'spec_review',
  'spec_approval',
  'planning',
  'implementing',
  'documenting',
  'versioning',
  'building',
  'testing',
  'release_approval',
  'merging',
  'deploying',
  'manual_step',
  'done',
  'canceled',
] as const;
export type TicketStatus = (typeof TICKET_STATUSES)[number];

export const TERMINAL_STATUSES = ['done', 'canceled'] as const satisfies readonly TicketStatus[];

export const WAITING_FOR_VALUES = [
  'none',
  'answer',
  'approval',
  'action',
  'limit',
  'resource',
] as const;
export type WaitingFor = (typeof WAITING_FOR_VALUES)[number];

/** "내 응답 대기"(04 4.2절)에 포함되는 대기 사유. */
export const RESPONSE_WAITING_FOR = [
  'answer',
  'approval',
  'action',
] as const satisfies readonly WaitingFor[];

export const HOLD_REASONS = [
  'paused',
  'question_paused',
  'failed',
  'interrupted',
  'limit_exhausted',
  'step_limit',
  'plan_confirm',
  'request_changed',
  'dependency_canceled',
  'no_change_needed',
  'no_subtasks',
  'release_rework',
  'push_failed',
  'manual_step',
] as const;
export type HoldReason = (typeof HOLD_REASONS)[number];

export const RESOLUTIONS = [
  'completed',
  'no_change',
  'canceled',
  'replanned',
  'parent_canceled',
] as const;
export type Resolution = (typeof RESOLUTIONS)[number];

export const ORIGINS = ['admin', 'plan', 'system'] as const;
export type Origin = (typeof ORIGINS)[number];

export const PRIORITIES = ['urgent', 'high', 'medium', 'low'] as const;
export type Priority = (typeof PRIORITIES)[number];

export const GRADES = ['critical', 'high', 'medium', 'low'] as const;
export type Grade = (typeof GRADES)[number];

export const SEVERITIES = ['S1', 'S2', 'S3', 'S4'] as const;
export type Severity = (typeof SEVERITIES)[number];

export const IMPORTANCES = ['I1', 'I2', 'I3'] as const;
export type Importance = (typeof IMPORTANCES)[number];

export const APPLY_STATES = [
  'evaluating',
  'approval_waiting',
  'queued',
  'applying',
  'applied',
  'rolled_back',
  'failed',
  'rejected',
  'superseded',
] as const;
export type ApplyState = (typeof APPLY_STATES)[number];

/** 시작 전 대기 사유. 표시 우선순위 순(19 10절). */
export const BLOCKED_BY_VALUES = [
  'dispatch_paused',
  'ai_blocked',
  'limit',
  'script_lock',
  'disk_blocked',
  'cleanup',
  'dependency',
  'parent_busy',
  'file_overlap',
  'resource',
  'slot',
  'build_slot',
  'merge_queue',
] as const;
export type BlockedBy = (typeof BLOCKED_BY_VALUES)[number];

/** 상태 표시 이름(05 2.2절). */
export const STATUS_LABELS: Record<TicketStatus, string> = {
  open: '접수',
  analyzing: '분석 중',
  spec_writing: 'spec 작성 중',
  spec_review: 'spec AI 검토 중',
  spec_approval: 'spec 승인 대기',
  planning: '계획 수립 중',
  implementing: '구현 중',
  documenting: '가이드 작성 중',
  versioning: '버전 반영 중',
  building: '릴리즈 빌드 중',
  testing: '최종 시험 중',
  release_approval: '배포 승인 대기',
  merging: '머지 중',
  deploying: '배포 중',
  manual_step: '수동 단계 대기',
  done: '완료',
  canceled: '취소',
};

// 05 2.3절: 칸반 열(왼쪽부터)과 상태 매핑.
export const KANBAN_COLUMNS = [
  { id: 'open', label: '접수', statuses: ['open'] },
  {
    id: 'design',
    label: '분석·설계',
    statuses: ['analyzing', 'spec_writing', 'spec_review', 'planning'],
  },
  { id: 'approval', label: '승인 대기', statuses: ['spec_approval', 'release_approval'] },
  {
    id: 'develop',
    label: '개발·검증',
    statuses: ['implementing', 'documenting', 'versioning', 'building', 'testing'],
  },
  { id: 'deliver', label: '반영·배포', statuses: ['merging', 'deploying', 'manual_step'] },
  { id: 'done', label: '완료', statuses: ['done'] },
  { id: 'canceled', label: '취소', statuses: ['canceled'] },
] as const satisfies readonly {
  id: string;
  label: string;
  statuses: readonly TicketStatus[];
}[];
export type KanbanColumnId = (typeof KANBAN_COLUMNS)[number]['id'];

const COLUMN_BY_STATUS = new Map<TicketStatus, KanbanColumnId>(
  KANBAN_COLUMNS.flatMap((c) => c.statuses.map((s) => [s, c.id] as const)),
);

export function kanbanColumnOf(status: TicketStatus): KanbanColumnId {
  const id = COLUMN_BY_STATUS.get(status);
  if (!id) throw new Error(`칸반 열이 없는 상태: ${status}`);
  return id;
}

export function isTerminalStatus(status: TicketStatus): boolean {
  return (TERMINAL_STATUSES as readonly string[]).includes(status);
}

/** 칸반 드래그로 허용하는 전이는 "취소" 열로 이동뿐이다(05 2.3절). */
export function isKanbanDropAllowed(from: TicketStatus, toColumn: KanbanColumnId): boolean {
  return toColumn === 'canceled' && !isTerminalStatus(from);
}

/** `action`일 때만 holdReason을 갖는다. 그 밖에는 null이어야 한다(05 2.1절). */
export function isConsistentWaiting(
  waitingFor: WaitingFor,
  holdReason: HoldReason | null,
): boolean {
  if (waitingFor === 'action') return holdReason !== null;
  return holdReason === null;
}

/** 그 상태가 요청 티켓의 승인 대기 상태인가(`waitingFor=approval`). */
export function isApprovalStatus(status: TicketStatus): boolean {
  return status === 'spec_approval' || status === 'release_approval';
}

// 07 3.2절: 프로젝트·온보딩·비밀정보 열거값. DB CHECK와 같은 목록.
export const PROJECT_STACKS = ['flutter', 'android', 'node', 'other'] as const;
export type ProjectStack = (typeof PROJECT_STACKS)[number];

export const PROJECT_STATUSES = ['setup', 'active', 'archived', 'deleted'] as const;
export type ProjectStatus = (typeof PROJECT_STATUSES)[number];

export const PROJECT_CREATED_VIA = ['onboarding', 'import', 'system'] as const;
export type ProjectCreatedVia = (typeof PROJECT_CREATED_VIA)[number];

export const WIZARD_STEP_KEYS = [
  'basic',
  'folder',
  'claude_init',
  'github',
  'settings',
  'select',
  'detect',
  'confirm',
  'supplement',
  'finish',
] as const;
export type WizardStepKey = (typeof WIZARD_STEP_KEYS)[number];

export const WIZARD_STEP_STATES = ['pending', 'running', 'done', 'failed', 'skipped'] as const;
export type WizardStepState = (typeof WIZARD_STEP_STATES)[number];

export const WIZARD_ARTIFACT_KINDS = [
  'dir',
  'file',
  'appended_lines',
  'git_init',
  'commit',
  'github_repo',
] as const;
export type WizardArtifactKind = (typeof WIZARD_ARTIFACT_KINDS)[number];

export const TRASH_KINDS = ['project_folder', 'worktree'] as const;
export type TrashKind = (typeof TRASH_KINDS)[number];

export const SECRET_STORAGES = ['env', 'file', 'db'] as const;
export type SecretStorage = (typeof SECRET_STORAGES)[number];

export const SETTING_SCOPES = ['global', 'project', 'ticket'] as const;
export type SettingScope = (typeof SETTING_SCOPES)[number];

export const TICKET_RELATION_KINDS = ['depends_on', 'relates'] as const;
export type TicketRelationKind = (typeof TICKET_RELATION_KINDS)[number];

export const TICKET_EVENT_KINDS = ['transition', 'waiting', 'field', 'relation', 'apply'] as const;
export type TicketEventKind = (typeof TICKET_EVENT_KINDS)[number];

export const EVENT_ACTORS = ['human', 'system', 'ai'] as const;
export type EventActor = (typeof EVENT_ACTORS)[number];

export const PLAN_KINDS = ['impl', 'spec'] as const;
export type PlanKind = (typeof PLAN_KINDS)[number];

export const PLAN_ITEM_STATES = ['pending', 'done', 'canceled'] as const;
export type PlanItemState = (typeof PLAN_ITEM_STATES)[number];

export const DOC_ACTIONS = ['create', 'modify', 'delete'] as const;
export type DocAction = (typeof DOC_ACTIONS)[number];

// ---- 07 3.5~3.11절 (Step 7): 코멘트·작업·Git·알림·정리·장애 ----

export const COMMENT_AUTHORS = ['admin', 'ai', 'system'] as const;
export const COMMENT_SOURCES = ['web', 'server'] as const;

export const DECISION_MODES = ['ask', 'pause'] as const;
export const DECISION_STATES = ['open', 'answered', 'expired'] as const;

export const APPROVAL_KINDS = ['spec', 'release', 'apply'] as const;
export const APPROVAL_STATES = ['pending', 'approved', 'rejected', 'expired'] as const;
export const APPROVAL_RETURN_STATUSES = ['implementing', 'documenting'] as const;
export const RELEASE_TRACKS = ['internal', 'alpha', 'beta', 'production'] as const;

export const JOB_KINDS = [
  'claude_init',
  'import_claude_md',
  'analyze',
  'spec_plan',
  'spec_doc',
  'spec_cross_check',
  'spec_optimize',
  'impl_plan',
  'implement',
  'guide',
  'version',
  'build',
  'test',
  'merge_sub',
  'merge',
  'deploy',
  'failure_analysis',
] as const;
export const JOB_RESOURCES = ['ai', 'build', 'other'] as const;
export const JOB_STATES = [
  'queued',
  'running',
  'waiting',
  'succeeded',
  'failed',
  'canceled',
] as const;
export const JOB_WAIT_REASONS = ['answer', 'approval', 'action', 'limit', 'resource'] as const;
export const PAUSE_CAUSES = ['memory', 'memory_emergency', 'load', 'disk'] as const;
export const PAUSE_STAGES = ['claude', 'verify', 'command'] as const;

export const RUN_STATUSES = [
  'running',
  'succeeded',
  'failed',
  'interrupted',
  'limit_reached',
  'needs_decision',
] as const;
export const INTERRUPT_REASONS = ['stop', 'cancel', 'server', 'environment', 'resource'] as const;
export const COMMAND_KINDS = [
  'setup',
  'verify',
  'test',
  'build',
  'deploy_build',
  'git',
  'deploy',
] as const;
export const COMMAND_STATUSES = [
  'running',
  'succeeded',
  'failed',
  'interrupted',
  'timed_out',
] as const;

export const BRANCH_STATES = ['active', 'merged', 'preserved', 'deleted'] as const;
export const COMMIT_LINK_SOURCES = ['server', 'trailer', 'head_range', 'manual'] as const;
export const COMMIT_ORIGINS = ['server', 'ai', 'external'] as const;
export const SPEC_CATEGORIES = ['spec', 'index', 'guide', 'decisions', 'asset'] as const;
export const SPEC_APPROVAL_STATUSES = ['draft', 'in_review', 'approved', 'deprecated'] as const;
export const SPEC_REVISION_ACTIONS = [
  'write',
  'cross-check',
  'optimize',
  'implement',
  'edit',
  'restore',
  'external',
] as const;
export const SPEC_REVISION_AUTHORS = ['ai', 'admin', 'external'] as const;
export const SPEC_APPROVAL_BASES = ['ticket', 'inherited', 'auto_merged', 'manual'] as const;

export const DEPLOY_TARGETS = ['none', 'google_play'] as const;
export const DEPLOY_STATES = [
  'not_started',
  'uploading',
  'uploaded',
  'verified',
  'skipped',
  'unknown',
] as const;

export const NOTIFICATION_EVENTS = [
  'question',
  'approval_request',
  'action_required',
  'ticket_done',
  'stage_progress',
  'limit_started',
  'limit_resumed',
  'reminder',
  'external_change',
  'resource_paused',
  'resource_resumed',
  'cleanup_done',
  'incident',
  'apply_result',
] as const;
export const DELIVERY_CHANNELS = ['web_push', 'slack'] as const;
export const DELIVERY_STATES = ['pending', 'sent', 'failed'] as const;
export const AUDIT_ACTOR_TYPES = ['admin', 'system', 'anonymous'] as const;
export const AUDIT_RESULTS = ['success', 'failure', 'denied'] as const;

export const CLEANUP_TRIGGERS = ['auto', 'manual'] as const;
export const CLEANUP_RESULTS = [
  'target_reached',
  'below_target',
  'below_start',
  'blocked',
  'interrupted',
] as const;
export const CLEANUP_RULES = [
  'A1',
  'A2',
  'A3',
  'A4',
  'A5',
  'A6',
  'A7',
  'A8',
  'downloads',
  'large_file',
  'unregistered_build',
  'local_repo',
  'android_avd',
  'docker_image',
  'docker_volume',
  'snap_revision',
  'unremovable',
] as const;
export type CleanupRule = (typeof CLEANUP_RULES)[number];
export const CLEANUP_ITEM_STATES = [
  'deleting',
  'deleted',
  'skipped',
  'failed',
  'candidate',
] as const;

export const INCIDENT_DETECTORS = ['DET-1', 'DET-2', 'DET-3', 'DET-4', 'DET-5', 'DET-6'] as const;
export const INCIDENT_DISPOSITIONS = ['created', 'merged', 'suppressed', 'recorded'] as const;
export const SELF_UPDATE_MODES = ['auto', 'approved'] as const;
export const SELF_UPDATE_RESULTS = ['applied', 'failed', 'rolled_back', 'returned'] as const;

/** 07 6절 보관 기간(밀리초). */
export const RETENTION_MS = {
  notifications: 90 * 86_400_000,
  events: 24 * 3_600_000,
  incidents: 90 * 86_400_000,
  cleanupRuns: 365 * 86_400_000,
  idempotencyKeys: 24 * 3_600_000,
  authSessions: 7 * 86_400_000,
  attachments: 30 * 86_400_000,
} as const;
