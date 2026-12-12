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
