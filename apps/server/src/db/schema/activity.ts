import { integer, real, sqliteTable, text, type AnySQLiteColumn } from 'drizzle-orm/sqlite-core';
import {
  APPROVAL_KINDS,
  APPROVAL_RETURN_STATUSES,
  APPROVAL_STATES,
  COMMENT_AUTHORS,
  COMMENT_KINDS,
  COMMENT_SOURCES,
  COMMAND_KINDS,
  COMMAND_STATUSES,
  DECISION_MODES,
  DECISION_STATES,
  INTERRUPT_REASONS,
  JOB_KINDS,
  JOB_RESOURCES,
  JOB_STATES,
  JOB_WAIT_REASONS,
  PAUSE_CAUSES,
  PAUSE_STAGES,
  PERSONA_IDS,
  RELEASE_TRACKS,
  RUN_STATUSES,
} from '@devserver/shared';
import { users } from './identity.js';
import { projects } from './projects.js';
import { planItems, tickets } from './tickets.js';

// 07 3.5절(코멘트·첨부·질문·승인)·3.6절(큐·run·AI 세션). SQL(migrations/)이 단일 출처.
// tickets.ts와 순환 import이므로 FK 참조는 모두 지연 평가(화살표)로 건다.

export const comments = sqliteTable('comments', {
  id: text('id').primaryKey(),
  ticketId: text('ticket_id')
    .notNull()
    .references(() => tickets.id, { onDelete: 'cascade' }),
  author: text('author', { enum: COMMENT_AUTHORS }).notNull(),
  kind: text('kind', { enum: COMMENT_KINDS }).notNull(),
  body: text('body').notNull(),
  source: text('source', { enum: COMMENT_SOURCES }).notNull(),
  userId: text('user_id').references(() => users.id, { onDelete: 'set null' }),
  runId: text('run_id').references((): AnySQLiteColumn => runs.id, { onDelete: 'set null' }),
  metaJson: text('meta_json'),
  dedupeKey: text('dedupe_key'),
  deliveredRunId: text('delivered_run_id').references((): AnySQLiteColumn => runs.id, {
    onDelete: 'set null',
  }),
  editedAt: integer('edited_at'),
  deletedAt: integer('deleted_at'),
  createdAt: integer('created_at').notNull(),
});

export const commentRevisions = sqliteTable('comment_revisions', {
  id: text('id').primaryKey(),
  commentId: text('comment_id')
    .notNull()
    .references(() => comments.id, { onDelete: 'cascade' }),
  body: text('body').notNull(),
  createdAt: integer('created_at').notNull(),
});

export const commentAnchors = sqliteTable('comment_anchors', {
  commentId: text('comment_id')
    .primaryKey()
    .references(() => comments.id, { onDelete: 'cascade' }),
  path: text('path').notNull(),
  commitSha: text('commit_sha').notNull(),
  heading: text('heading'),
  lineStart: integer('line_start'),
  lineEnd: integer('line_end'),
  quote: text('quote'),
  resolvedAt: integer('resolved_at'),
});

export const attachments = sqliteTable('attachments', {
  id: text('id').primaryKey(),
  ticketId: text('ticket_id')
    .notNull()
    .references(() => tickets.id, { onDelete: 'cascade' }),
  commentId: text('comment_id').references(() => comments.id, { onDelete: 'cascade' }),
  fileName: text('file_name').notNull(),
  storedPath: text('stored_path').notNull(),
  mimeType: text('mime_type').notNull(),
  sizeBytes: integer('size_bytes').notNull(),
  sha256: text('sha256').notNull(),
  deletedAt: integer('deleted_at'),
  createdAt: integer('created_at').notNull(),
});

export const decisionRequests = sqliteTable('decision_requests', {
  id: text('id').primaryKey(),
  ticketId: text('ticket_id')
    .notNull()
    .references(() => tickets.id, { onDelete: 'cascade' }),
  questionCommentId: text('question_comment_id')
    .notNull()
    .references(() => comments.id, { onDelete: 'cascade' }),
  answerCommentId: text('answer_comment_id').references(() => comments.id, {
    onDelete: 'set null',
  }),
  runId: text('run_id').references((): AnySQLiteColumn => runs.id, { onDelete: 'set null' }),
  mode: text('mode', { enum: DECISION_MODES }).notNull(),
  stage: text('stage').notNull(),
  summary: text('summary').notNull(),
  optionsJson: text('options_json').notNull(),
  state: text('state', { enum: DECISION_STATES }).notNull().default('open'),
  selectedOption: integer('selected_option'),
  decisionCommitSha: text('decision_commit_sha'),
  answeredAt: integer('answered_at'),
  createdAt: integer('created_at').notNull(),
});

export const approvals = sqliteTable('approvals', {
  id: text('id').primaryKey(),
  ticketId: text('ticket_id')
    .notNull()
    .references(() => tickets.id, { onDelete: 'cascade' }),
  kind: text('kind', { enum: APPROVAL_KINDS }).notNull(),
  state: text('state', { enum: APPROVAL_STATES }).notNull().default('pending'),
  requestCommentId: text('request_comment_id')
    .notNull()
    .references(() => comments.id, { onDelete: 'cascade' }),
  decisionCommentId: text('decision_comment_id').references(() => comments.id, {
    onDelete: 'set null',
  }),
  commitSha: text('commit_sha').notNull(),
  baseCommitSha: text('base_commit_sha'),
  criteriaJson: text('criteria_json'),
  returnStatus: text('return_status', { enum: APPROVAL_RETURN_STATUSES }),
  versionName: text('version_name'),
  artifactSha256: text('artifact_sha256'),
  track: text('track', { enum: RELEASE_TRACKS }),
  userFraction: real('user_fraction'),
  decidedBy: text('decided_by').references(() => users.id, { onDelete: 'set null' }),
  decidedAt: integer('decided_at'),
  expiredReason: text('expired_reason'),
  createdAt: integer('created_at').notNull(),
});

export const approvalDocuments = sqliteTable('approval_documents', {
  approvalId: text('approval_id')
    .notNull()
    .references(() => approvals.id, { onDelete: 'cascade' }),
  path: text('path').notNull(),
  blobSha: text('blob_sha'),
});

export const jobs = sqliteTable('jobs', {
  id: text('id').primaryKey(),
  projectId: text('project_id')
    .notNull()
    .references(() => projects.id, { onDelete: 'restrict' }),
  ticketId: text('ticket_id')
    .notNull()
    .references(() => tickets.id, { onDelete: 'cascade' }),
  kind: text('kind', { enum: JOB_KINDS }).notNull(),
  resource: text('resource', { enum: JOB_RESOURCES }).notNull(),
  persona: text('persona', { enum: PERSONA_IDS }),
  planItemId: text('plan_item_id').references(() => planItems.id, { onDelete: 'set null' }),
  state: text('state', { enum: JOB_STATES }).notNull().default('queued'),
  waitReason: text('wait_reason', { enum: JOB_WAIT_REASONS }),
  queueRank: integer('queue_rank').notNull().default(1),
  queuedAt: integer('queued_at').notNull(),
  notBeforeAt: integer('not_before_at'),
  retryCount: integer('retry_count').notNull().default(0),
  limitWaitCount: integer('limit_wait_count').notNull().default(0),
  interruptCount: integer('interrupt_count').notNull().default(0),
  pauseCause: text('pause_cause', { enum: PAUSE_CAUSES }),
  pauseDetailJson: text('pause_detail_json'),
  pauseStage: text('pause_stage', { enum: PAUSE_STAGES }),
  pausedAt: integer('paused_at'),
  pauseCount: integer('pause_count').notNull().default(0),
  promotedAt: integer('promoted_at'),
  protectedUntilAt: integer('protected_until_at'),
  resourceWaitSinceAt: integer('resource_wait_since_at'),
  scopeSnapshot: text('scope_snapshot'),
  portSlot: integer('port_slot'),
  payloadJson: text('payload_json'),
  createdAt: integer('created_at').notNull(),
  finishedAt: integer('finished_at'),
});

export const aiSessions = sqliteTable('ai_sessions', {
  id: text('id').primaryKey(),
  projectId: text('project_id')
    .notNull()
    .references(() => projects.id, { onDelete: 'restrict' }),
  ticketId: text('ticket_id')
    .notNull()
    .references(() => tickets.id, { onDelete: 'cascade' }),
  cwd: text('cwd').notNull(),
  persona: text('persona', { enum: PERSONA_IDS }).notNull(),
  resumable: integer('resumable').notNull().default(1),
  createdAt: integer('created_at').notNull(),
  lastUsedAt: integer('last_used_at').notNull(),
});

export const limitEvents = sqliteTable('limit_events', {
  id: text('id').primaryKey(),
  detectedAt: integer('detected_at').notNull(),
  resumeAt: integer('resume_at').notNull(),
  sourceText: text('source_text'),
  clearedAt: integer('cleared_at'),
});

export const runs = sqliteTable('runs', {
  id: text('id').primaryKey(),
  jobId: text('job_id')
    .notNull()
    .references(() => jobs.id, { onDelete: 'cascade' }),
  projectId: text('project_id')
    .notNull()
    .references(() => projects.id, { onDelete: 'restrict' }),
  ticketId: text('ticket_id')
    .notNull()
    .references(() => tickets.id, { onDelete: 'cascade' }),
  sessionId: text('session_id')
    .notNull()
    .references(() => aiSessions.id, { onDelete: 'cascade' }),
  attemptNo: integer('attempt_no').notNull(),
  status: text('status', { enum: RUN_STATUSES }).notNull().default('running'),
  interruptReason: text('interrupt_reason', { enum: INTERRUPT_REASONS }),
  persona: text('persona', { enum: PERSONA_IDS }).notNull(),
  pid: integer('pid'),
  pgid: integer('pgid'),
  procStartTicks: integer('proc_start_ticks'),
  model: text('model'),
  configJson: text('config_json').notNull(),
  inputJson: text('input_json').notNull(),
  logDir: text('log_dir').notNull(),
  exitCode: integer('exit_code'),
  verifyExitCode: integer('verify_exit_code'),
  turns: integer('turns'),
  costUsd: real('cost_usd'),
  headBefore: text('head_before'),
  headAfter: text('head_after'),
  failureSummary: text('failure_summary'),
  resultJson: text('result_json'),
  limitEventId: text('limit_event_id').references(() => limitEvents.id, { onDelete: 'set null' }),
  startedAt: integer('started_at').notNull(),
  endedAt: integer('ended_at'),
});

export const commandRuns = sqliteTable('command_runs', {
  id: text('id').primaryKey(),
  jobId: text('job_id')
    .notNull()
    .references(() => jobs.id, { onDelete: 'cascade' }),
  runId: text('run_id').references(() => runs.id, { onDelete: 'set null' }),
  kind: text('kind', { enum: COMMAND_KINDS }).notNull(),
  command: text('command').notNull(),
  status: text('status', { enum: COMMAND_STATUSES }).notNull(),
  interruptReason: text('interrupt_reason', { enum: INTERRUPT_REASONS }),
  pid: integer('pid'),
  pgid: integer('pgid'),
  procStartTicks: integer('proc_start_ticks'),
  exitCode: integer('exit_code'),
  logPath: text('log_path').notNull(),
  startedAt: integer('started_at').notNull(),
  endedAt: integer('ended_at'),
});
