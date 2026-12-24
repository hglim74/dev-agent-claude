import { integer, real, sqliteTable, text, type AnySQLiteColumn } from 'drizzle-orm/sqlite-core';
import {
  ACTION_ITEM_STATES,
  MEETING_ITEM_TICKET_TYPES,
  MEETING_MESSAGE_ROLES,
  MEETING_MESSAGE_STATUSES,
  MEETING_ROLES,
  MEETING_ROOM_STATUSES,
  MEETING_RUN_PURPOSES,
  MEETING_STOP_REASONS,
  PRIORITIES,
} from '@devserver/shared';
import { users } from './identity.js';
import { projects } from './projects.js';
import { tickets } from './tickets.js';

// 07 3.12절(미팅룸). CHECK·부분 인덱스는 마이그레이션 SQL(0002)이 단일 출처이고, 여기서는 열·참조만 선언한다.

const MEETING_RUN_STATUSES = [
  'queued',
  'running',
  'ok',
  'failed',
  'timeout',
  'canceled',
  'interrupted',
] as const;
const MEETING_WAIT_REASONS = ['slot', 'resource', 'limit'] as const;
const MEETING_INTERRUPT_REASONS = ['stop', 'cancel', 'server', 'environment', 'resource'] as const;

export const meetingRooms = sqliteTable('meeting_rooms', {
  id: text('id').primaryKey(),
  projectId: text('project_id')
    .notNull()
    .references(() => projects.id, { onDelete: 'restrict' }),
  number: integer('number').notNull(),
  key: text('key').notNull(),
  title: text('title').notNull(),
  agenda: text('agenda').notNull().default(''),
  status: text('status', { enum: MEETING_ROOM_STATUSES }).notNull().default('open'),
  lastSeq: integer('last_seq').notNull().default(0),
  lastMessageAt: integer('last_message_at'),
  createdBy: text('created_by').references(() => users.id, { onDelete: 'set null' }),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
  closedAt: integer('closed_at'),
});

export const meetingRuns = sqliteTable('meeting_runs', {
  id: text('id').primaryKey(),
  roomId: text('room_id')
    .notNull()
    .references(() => meetingRooms.id, { onDelete: 'cascade' }),
  projectId: text('project_id')
    .notNull()
    .references(() => projects.id, { onDelete: 'restrict' }),
  purpose: text('purpose', { enum: MEETING_RUN_PURPOSES }).notNull(),
  role: text('role', { enum: MEETING_ROLES }),
  triggerMessageId: text('trigger_message_id').references(
    (): AnySQLiteColumn => meetingMessages.id,
    { onDelete: 'set null' },
  ),
  status: text('status', { enum: MEETING_RUN_STATUSES }).notNull().default('queued'),
  waitReason: text('wait_reason', { enum: MEETING_WAIT_REASONS }),
  interruptReason: text('interrupt_reason', { enum: MEETING_INTERRUPT_REASONS }),
  waitNotifiedAt: integer('wait_notified_at'),
  model: text('model'),
  configJson: text('config_json'),
  logDir: text('log_dir'),
  exitCode: integer('exit_code'),
  inputTokens: integer('input_tokens'),
  outputTokens: integer('output_tokens'),
  costUsd: real('cost_usd'),
  failureSummary: text('failure_summary'),
  queuedAt: integer('queued_at').notNull(),
  startedAt: integer('started_at'),
  endedAt: integer('ended_at'),
});

export const meetingMessages = sqliteTable('meeting_messages', {
  id: text('id').primaryKey(),
  roomId: text('room_id')
    .notNull()
    .references(() => meetingRooms.id, { onDelete: 'cascade' }),
  seq: integer('seq').notNull(),
  speaker: text('speaker', { enum: MEETING_MESSAGE_ROLES }).notNull(),
  body: text('body').notNull().default(''),
  status: text('status', { enum: MEETING_MESSAGE_STATUSES }).notNull().default('done'),
  stopReason: text('stop_reason', { enum: MEETING_STOP_REASONS }),
  truncated: integer('truncated').notNull().default(0),
  contextTrimmed: integer('context_trimmed').notNull().default(0),
  mentionsJson: text('mentions_json'),
  triggerMessageId: text('trigger_message_id').references(
    (): AnySQLiteColumn => meetingMessages.id,
    { onDelete: 'set null' },
  ),
  attemptNo: integer('attempt_no').notNull().default(1),
  runId: text('run_id').references((): AnySQLiteColumn => meetingRuns.id, {
    onDelete: 'set null',
  }),
  metaJson: text('meta_json'),
  createdBy: text('created_by').references(() => users.id, { onDelete: 'set null' }),
  createdAt: integer('created_at').notNull(),
  completedAt: integer('completed_at'),
});

export const meetingSummaries = sqliteTable('meeting_summaries', {
  id: text('id').primaryKey(),
  roomId: text('room_id')
    .notNull()
    .references(() => meetingRooms.id, { onDelete: 'cascade' }),
  version: integer('version').notNull(),
  runId: text('run_id').references(() => meetingRuns.id, { onDelete: 'set null' }),
  decisionsJson: text('decisions_json').notNull(),
  openIssuesJson: text('open_issues_json').notNull(),
  coveredSeq: integer('covered_seq').notNull(),
  createdBy: text('created_by').references(() => users.id, { onDelete: 'set null' }),
  createdAt: integer('created_at').notNull(),
});

export const meetingActionItems = sqliteTable('meeting_action_items', {
  id: text('id').primaryKey(),
  roomId: text('room_id')
    .notNull()
    .references(() => meetingRooms.id, { onDelete: 'cascade' }),
  summaryId: text('summary_id')
    .notNull()
    .references(() => meetingSummaries.id, { onDelete: 'cascade' }),
  itemNo: integer('item_no').notNull(),
  sourceMessageId: text('source_message_id').references(() => meetingMessages.id, {
    onDelete: 'set null',
  }),
  evidenceJson: text('evidence_json').notNull().default('[]'),
  title: text('title').notNull(),
  description: text('description').notNull().default(''),
  suggestedType: text('suggested_type', { enum: MEETING_ITEM_TICKET_TYPES }),
  suggestedPriority: text('suggested_priority', { enum: PRIORITIES }).notNull().default('medium'),
  state: text('state', { enum: ACTION_ITEM_STATES }).notNull().default('candidate'),
  ticketId: text('ticket_id').references(() => tickets.id, { onDelete: 'restrict' }),
  approvedJson: text('approved_json'),
  linkedAt: integer('linked_at'),
  linkedBy: text('linked_by').references(() => users.id, { onDelete: 'set null' }),
  dismissedAt: integer('dismissed_at'),
  lastError: text('last_error'),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
});
