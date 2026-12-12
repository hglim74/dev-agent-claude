import {
  integer,
  primaryKey,
  sqliteTable,
  text,
  type AnySQLiteColumn,
} from 'drizzle-orm/sqlite-core';
import {
  APPLY_STATES,
  EVENT_ACTORS,
  GRADES,
  HOLD_REASONS,
  IMPORTANCES,
  ORIGINS,
  PERSONA_IDS,
  PLAN_ITEM_STATES,
  PLAN_KINDS,
  DOC_ACTIONS,
  PRIORITIES,
  RESOLUTIONS,
  SETTING_SCOPES,
  SEVERITIES,
  SPEC_VERDICTS,
  TICKET_EVENT_KINDS,
  TICKET_RELATION_KINDS,
  TICKET_STATUSES,
  TICKET_TYPES,
  WAITING_FOR_VALUES,
} from '@devserver/shared';
import { users } from './identity.js';
import { projects } from './projects.js';
import { runs } from './activity.js';

// 07 3.3절·3.4절. SQL(migrations/)이 단일 출처.

export const tickets = sqliteTable('tickets', {
  id: text('id').primaryKey(),
  projectId: text('project_id')
    .notNull()
    .references(() => projects.id, { onDelete: 'restrict' }),
  number: integer('number').notNull(),
  key: text('key').notNull(),
  type: text('type', { enum: TICKET_TYPES }).notNull(),
  title: text('title').notNull(),
  description: text('description').notNull().default(''),
  status: text('status', { enum: TICKET_STATUSES }).notNull().default('open'),
  waitingFor: text('waiting_for', { enum: WAITING_FOR_VALUES }).notNull().default('none'),
  holdReason: text('hold_reason', { enum: HOLD_REASONS }),
  waitingSinceAt: integer('waiting_since_at'),
  resolution: text('resolution', { enum: RESOLUTIONS }),
  priority: text('priority', { enum: PRIORITIES }).notNull().default('medium'),
  parentId: text('parent_id').references((): AnySQLiteColumn => tickets.id, {
    onDelete: 'cascade',
  }),
  planOrder: integer('plan_order'),
  stopAfterPlan: integer('stop_after_plan').notNull().default(0),
  alwaysApproveSpec: integer('always_approve_spec').notNull().default(0),
  specVerdict: text('spec_verdict', { enum: SPEC_VERDICTS }),
  specRejected: integer('spec_rejected').notNull().default(0),
  requestChangedAt: integer('request_changed_at'),
  stepsSinceConfirm: integer('steps_since_confirm').notNull().default(0),
  autoFixCount: integer('auto_fix_count').notNull().default(0),
  revertOfSha: text('revert_of_sha'),
  origin: text('origin', { enum: ORIGINS }).notNull(),
  persona: text('persona', { enum: PERSONA_IDS }),
  changeFilesJson: text('change_files_json'),
  fingerprint: text('fingerprint'),
  fixGeneration: integer('fix_generation').notNull().default(0),
  severity: text('severity', { enum: SEVERITIES }),
  importance: text('importance', { enum: IMPORTANCES }),
  grade: text('grade', { enum: GRADES }),
  serverGrade: text('server_grade', { enum: GRADES }),
  autoApplyBlocked: integer('auto_apply_blocked').notNull().default(0),
  applyState: text('apply_state', { enum: APPLY_STATES }),
  incidentRunCount: integer('incident_run_count').notNull().default(0),
  ackedAt: integer('acked_at'),
  ackedBy: text('acked_by').references(() => users.id, { onDelete: 'set null' }),
  realertCount: integer('realert_count').notNull().default(0),
  nextRealertAt: integer('next_realert_at'),
  createdBy: text('created_by').references(() => users.id, { onDelete: 'set null' }),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
  completedAt: integer('completed_at'),
});

export const ticketLabels = sqliteTable(
  'ticket_labels',
  {
    ticketId: text('ticket_id')
      .notNull()
      .references(() => tickets.id, { onDelete: 'cascade' }),
    label: text('label').notNull(),
  },
  (t) => [primaryKey({ columns: [t.ticketId, t.label] })],
);

export const ticketRelations = sqliteTable(
  'ticket_relations',
  {
    fromTicketId: text('from_ticket_id')
      .notNull()
      .references(() => tickets.id, { onDelete: 'cascade' }),
    toTicketId: text('to_ticket_id')
      .notNull()
      .references(() => tickets.id, { onDelete: 'cascade' }),
    kind: text('kind', { enum: TICKET_RELATION_KINDS }).notNull(),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.fromTicketId, t.toTicketId, t.kind] })],
);

export const ticketEvents = sqliteTable('ticket_events', {
  id: text('id').primaryKey(),
  ticketId: text('ticket_id')
    .notNull()
    .references(() => tickets.id, { onDelete: 'cascade' }),
  kind: text('kind', { enum: TICKET_EVENT_KINDS }).notNull(),
  actor: text('actor', { enum: EVENT_ACTORS }).notNull(),
  event: text('event').notNull(),
  fromValue: text('from_value'),
  toValue: text('to_value'),
  userId: text('user_id').references(() => users.id, { onDelete: 'set null' }),
  runId: text('run_id').references((): AnySQLiteColumn => runs.id, { onDelete: 'set null' }),
  createdAt: integer('created_at').notNull(),
});

export const plans = sqliteTable('plans', {
  id: text('id').primaryKey(),
  ticketId: text('ticket_id')
    .notNull()
    .references(() => tickets.id, { onDelete: 'cascade' }),
  kind: text('kind', { enum: PLAN_KINDS }).notNull(),
  revision: integer('revision').notNull(),
  sourceRunId: text('source_run_id').references((): AnySQLiteColumn => runs.id, {
    onDelete: 'set null',
  }),
  resultHash: text('result_hash').notNull(),
  supersededAt: integer('superseded_at'),
  createdAt: integer('created_at').notNull(),
});

export const planItems = sqliteTable('plan_items', {
  id: text('id').primaryKey(),
  planId: text('plan_id')
    .notNull()
    .references(() => plans.id, { onDelete: 'cascade' }),
  seq: integer('seq').notNull(),
  title: text('title').notNull(),
  detailJson: text('detail_json').notNull(),
  subtaskId: text('subtask_id').references(() => tickets.id, { onDelete: 'set null' }),
  docPath: text('doc_path'),
  docAction: text('doc_action', { enum: DOC_ACTIONS }),
  state: text('state', { enum: PLAN_ITEM_STATES }).notNull().default('pending'),
  commitSha: text('commit_sha'),
});

export const settings = sqliteTable('settings', {
  id: text('id').primaryKey(),
  scope: text('scope', { enum: SETTING_SCOPES }).notNull(),
  projectId: text('project_id').references(() => projects.id, { onDelete: 'restrict' }),
  ticketId: text('ticket_id').references(() => tickets.id, { onDelete: 'cascade' }),
  key: text('key').notNull(),
  valueJson: text('value_json').notNull(),
  updatedBy: text('updated_by').references(() => users.id, { onDelete: 'set null' }),
  updatedAt: integer('updated_at').notNull(),
});
