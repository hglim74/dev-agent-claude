import { integer, real, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import {
  AUDIT_ACTOR_TYPES,
  AUDIT_RESULTS,
  CLEANUP_ITEM_STATES,
  CLEANUP_RESULTS,
  CLEANUP_RULES,
  CLEANUP_TRIGGERS,
  DELIVERY_CHANNELS,
  DELIVERY_STATES,
  INCIDENT_DETECTORS,
  INCIDENT_DISPOSITIONS,
  NOTIFICATION_EVENTS,
  SELF_UPDATE_MODES,
  SELF_UPDATE_RESULTS,
  SEVERITIES,
  IMPORTANCES,
} from '@devserver/shared';
import { users } from './identity.js';
import { projects } from './projects.js';
import { tickets } from './tickets.js';
import { approvals, comments } from './activity.js';

// 07 3.9절(알림·이벤트·감사)·3.10절(디스크 정리)·3.11절(자가 장애·운영 반영).

export const notifications = sqliteTable('notifications', {
  id: text('id').primaryKey(),
  event: text('event', { enum: NOTIFICATION_EVENTS }).notNull(),
  projectId: text('project_id').references(() => projects.id, { onDelete: 'restrict' }),
  ticketId: text('ticket_id').references(() => tickets.id, { onDelete: 'cascade' }),
  commentId: text('comment_id').references(() => comments.id, { onDelete: 'cascade' }),
  title: text('title').notNull(),
  inApp: integer('in_app').notNull().default(1),
  dedupeKey: text('dedupe_key').notNull(),
  readAt: integer('read_at'),
  createdAt: integer('created_at').notNull(),
});

export const pushSubscriptions = sqliteTable('push_subscriptions', {
  id: text('id').primaryKey(),
  userId: text('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  endpoint: text('endpoint').notNull(),
  p256dh: text('p256dh').notNull(),
  auth: text('auth').notNull(),
  deviceLabel: text('device_label'),
  createdAt: integer('created_at').notNull(),
  lastSuccessAt: integer('last_success_at'),
});

export const notificationDeliveries = sqliteTable('notification_deliveries', {
  id: text('id').primaryKey(),
  notificationId: text('notification_id')
    .notNull()
    .references(() => notifications.id, { onDelete: 'cascade' }),
  channel: text('channel', { enum: DELIVERY_CHANNELS }).notNull(),
  subscriptionId: text('subscription_id').references(() => pushSubscriptions.id, {
    onDelete: 'set null',
  }),
  state: text('state', { enum: DELIVERY_STATES }).notNull().default('pending'),
  attemptCount: integer('attempt_count').notNull().default(0),
  nextAttemptAt: integer('next_attempt_at'),
  lastError: text('last_error'),
  sentAt: integer('sent_at'),
});

export const events = sqliteTable('events', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  type: text('type').notNull(),
  projectId: text('project_id'),
  ticketId: text('ticket_id'),
  payloadJson: text('payload_json').notNull(),
  createdAt: integer('created_at').notNull(),
});

export const auditLogs = sqliteTable('audit_logs', {
  id: text('id').primaryKey(),
  actorType: text('actor_type', { enum: AUDIT_ACTOR_TYPES }).notNull(),
  actorId: text('actor_id'),
  action: text('action').notNull(),
  targetType: text('target_type').notNull(),
  targetId: text('target_id'),
  projectId: text('project_id'),
  beforeJson: text('before_json'),
  afterJson: text('after_json'),
  result: text('result', { enum: AUDIT_RESULTS }).notNull(),
  ip: text('ip'),
  createdAt: integer('created_at').notNull(),
});

export const cleanupRuns = sqliteTable('cleanup_runs', {
  id: text('id').primaryKey(),
  triggerKind: text('trigger_kind', { enum: CLEANUP_TRIGGERS }).notNull(),
  autoDelete: integer('auto_delete').notNull(),
  startFreeGb: real('start_free_gb').notNull(),
  endFreeGb: real('end_free_gb'),
  targetGb: real('target_gb').notNull(),
  freedBytes: integer('freed_bytes').notNull().default(0),
  result: text('result', { enum: CLEANUP_RESULTS }),
  scannedAt: integer('scanned_at'),
  scanPartial: integer('scan_partial').notNull().default(0),
  startedAt: integer('started_at').notNull(),
  endedAt: integer('ended_at'),
});

export const cleanupItems = sqliteTable('cleanup_items', {
  id: text('id').primaryKey(),
  runId: text('run_id')
    .notNull()
    .references(() => cleanupRuns.id, { onDelete: 'cascade' }),
  rule: text('rule', { enum: CLEANUP_RULES }).notNull(),
  path: text('path').notNull(),
  projectId: text('project_id'),
  sizeBytes: integer('size_bytes').notNull().default(0),
  modifiedAt: integer('modified_at'),
  inode: integer('inode'),
  state: text('state', { enum: CLEANUP_ITEM_STATES }).notNull(),
  reason: text('reason'),
  renamedPath: text('renamed_path'),
  approvedBy: text('approved_by').references(() => users.id, { onDelete: 'set null' }),
  approvedAt: integer('approved_at'),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
});

export const cleanupLocks = sqliteTable('cleanup_locks', {
  path: text('path').primaryKey(),
  projectId: text('project_id').references(() => projects.id, { onDelete: 'restrict' }),
  runId: text('run_id')
    .notNull()
    .references(() => cleanupRuns.id, { onDelete: 'cascade' }),
  createdAt: integer('created_at').notNull(),
});

export const incidents = sqliteTable('incidents', {
  id: text('id').primaryKey(),
  fingerprint: text('fingerprint').notNull(),
  detector: text('detector', { enum: INCIDENT_DETECTORS }).notNull(),
  errorClass: text('error_class').notNull(),
  message: text('message').notNull(),
  severity: text('severity', { enum: SEVERITIES }).notNull(),
  importance: text('importance', { enum: IMPORTANCES }).notNull(),
  disposition: text('disposition', { enum: INCIDENT_DISPOSITIONS }).notNull(),
  ticketId: text('ticket_id').references(() => tickets.id, { onDelete: 'set null' }),
  detailJson: text('detail_json').notNull(),
  occurredAt: integer('occurred_at').notNull(),
});

export const selfUpdates = sqliteTable('self_updates', {
  id: text('id').primaryKey(),
  ticketId: text('ticket_id').references(() => tickets.id, { onDelete: 'set null' }),
  fromCommitSha: text('from_commit_sha').notNull(),
  toCommitSha: text('to_commit_sha').notNull(),
  tagName: text('tag_name'),
  mode: text('mode', { enum: SELF_UPDATE_MODES }).notNull(),
  approvalId: text('approval_id').references(() => approvals.id, { onDelete: 'set null' }),
  hasMigration: integer('has_migration').notNull().default(0),
  step: integer('step').notNull().default(1),
  waitRetryCount: integer('wait_retry_count').notNull().default(0),
  dispatchWasPaused: integer('dispatch_was_paused').notNull().default(0),
  previousReleasePath: text('previous_release_path'),
  backupPath: text('backup_path'),
  result: text('result', { enum: SELF_UPDATE_RESULTS }),
  failureSummary: text('failure_summary'),
  requestedAt: integer('requested_at').notNull(),
  switchedAt: integer('switched_at'),
  endedAt: integer('ended_at'),
});
