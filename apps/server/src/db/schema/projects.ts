import { blob, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import {
  PROJECT_STACKS,
  PROJECT_STATUSES,
  PROJECT_CREATED_VIA,
  WIZARD_STEP_KEYS,
  WIZARD_STEP_STATES,
  WIZARD_ARTIFACT_KINDS,
  TRASH_KINDS,
  SECRET_STORAGES,
} from '@devserver/shared';

// 07 3.2절.

export const projects = sqliteTable('projects', {
  id: text('id').primaryKey(),
  slug: text('slug').notNull(),
  ticketPrefix: text('ticket_prefix').notNull(),
  slugReleased: integer('slug_released').notNull().default(0),
  nextTicketNo: integer('next_ticket_no').notNull().default(1),
  nextMeetingNo: integer('next_meeting_no').notNull().default(1),
  name: text('name').notNull(),
  description: text('description').notNull().default(''),
  stack: text('stack', { enum: PROJECT_STACKS }).notNull(),
  folderPath: text('folder_path').notNull(),
  status: text('status', { enum: PROJECT_STATUSES }).notNull(),
  createdVia: text('created_via', { enum: PROJECT_CREATED_VIA }).notNull(),
  isSystem: integer('is_system').notNull().default(0),
  originUrl: text('origin_url'),
  githubOwner: text('github_owner'),
  githubRepo: text('github_repo'),
  checkResultJson: text('check_result_json'),
  checkedAt: integer('checked_at'),
  lastSyncedCommit: text('last_synced_commit'),
  syncedAt: integer('synced_at'),
  syncError: text('sync_error'),
  lastActivityAt: integer('last_activity_at').notNull(),
  archivedAt: integer('archived_at'),
  deletedAt: integer('deleted_at'),
  purgedAt: integer('purged_at'),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
});

export const wizardSteps = sqliteTable('wizard_steps', {
  projectId: text('project_id')
    .notNull()
    .references(() => projects.id, { onDelete: 'restrict' }),
  stepKey: text('step_key', { enum: WIZARD_STEP_KEYS }).notNull(),
  state: text('state', { enum: WIZARD_STEP_STATES }).notNull().default('pending'),
  inputJson: text('input_json'),
  resultJson: text('result_json'),
  error: text('error'),
  updatedAt: integer('updated_at').notNull(),
});

export const wizardArtifacts = sqliteTable('wizard_artifacts', {
  id: text('id').primaryKey(),
  projectId: text('project_id')
    .notNull()
    .references(() => projects.id, { onDelete: 'restrict' }),
  kind: text('kind', { enum: WIZARD_ARTIFACT_KINDS }).notNull(),
  ref: text('ref').notNull(),
  contentSha: text('content_sha'),
  revertedAt: integer('reverted_at'),
  createdAt: integer('created_at').notNull(),
});

export const trashEntries = sqliteTable('trash_entries', {
  id: text('id').primaryKey(),
  projectId: text('project_id')
    .notNull()
    .references(() => projects.id, { onDelete: 'restrict' }),
  kind: text('kind', { enum: TRASH_KINDS }).notNull(),
  originalPath: text('original_path').notNull(),
  trashPath: text('trash_path').notNull(),
  expiresAt: integer('expires_at').notNull(),
  purgedAt: integer('purged_at'),
  createdAt: integer('created_at').notNull(),
});

export const secretRefs = sqliteTable('secret_refs', {
  id: text('id').primaryKey(),
  projectId: text('project_id').references(() => projects.id, { onDelete: 'restrict' }),
  name: text('name').notNull(),
  storage: text('storage', { enum: SECRET_STORAGES }).notNull(),
  ref: text('ref'),
  ciphertext: blob('ciphertext', { mode: 'buffer' }),
  nonce: blob('nonce', { mode: 'buffer' }),
  keyVersion: integer('key_version'),
  updatedAt: integer('updated_at').notNull(),
  createdAt: integer('created_at').notNull(),
});
