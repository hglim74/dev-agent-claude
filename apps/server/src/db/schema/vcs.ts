import { integer, primaryKey, real, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import {
  BRANCH_STATES,
  COMMIT_LINK_SOURCES,
  COMMIT_ORIGINS,
  DEPLOY_STATES,
  DEPLOY_TARGETS,
  RELEASE_TRACKS,
  SPEC_APPROVAL_BASES,
  SPEC_APPROVAL_STATUSES,
  SPEC_CATEGORIES,
  SPEC_REVISION_ACTIONS,
  SPEC_REVISION_AUTHORS,
} from '@devserver/shared';
import { users } from './identity.js';
import { projects } from './projects.js';
import { tickets } from './tickets.js';
import { approvals, runs } from './activity.js';

// 07 3.7절(브랜치·commit·spec 개정)·3.8절(릴리즈, 테이블만).

export const ticketBranches = sqliteTable('ticket_branches', {
  ticketId: text('ticket_id')
    .primaryKey()
    .references(() => tickets.id, { onDelete: 'cascade' }),
  branchName: text('branch_name').notNull(),
  worktreePath: text('worktree_path'),
  baseCommit: text('base_commit').notNull(),
  headCommit: text('head_commit').notNull(),
  state: text('state', { enum: BRANCH_STATES }).notNull(),
  mergeCommitSha: text('merge_commit_sha'),
  prNumber: integer('pr_number'),
  pushedAt: integer('pushed_at'),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
});

export const gitCommits = sqliteTable(
  'git_commits',
  {
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'restrict' }),
    sha: text('sha').notNull(),
    ticketId: text('ticket_id').references(() => tickets.id, { onDelete: 'set null' }),
    runId: text('run_id').references(() => runs.id, { onDelete: 'set null' }),
    linkSource: text('link_source', { enum: COMMIT_LINK_SOURCES }),
    origin: text('origin', { enum: COMMIT_ORIGINS }).notNull(),
    isMerge: integer('is_merge').notNull().default(0),
    onDefaultBranch: integer('on_default_branch').notNull().default(0),
    subject: text('subject').notNull(),
    committedAt: integer('committed_at').notNull(),
    pushedAt: integer('pushed_at'),
  },
  (t) => [primaryKey({ columns: [t.projectId, t.sha] })],
);

export const specDocuments = sqliteTable(
  'spec_documents',
  {
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'restrict' }),
    path: text('path').notNull(),
    category: text('category', { enum: SPEC_CATEGORIES }).notNull(),
    title: text('title'),
    blobSha: text('blob_sha'),
    version: integer('version').notNull().default(0),
    approvalStatus: text('approval_status', { enum: SPEC_APPROVAL_STATUSES }),
    deletedAt: integer('deleted_at'),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.projectId, t.path] })],
);

export const specRevisions = sqliteTable(
  'spec_revisions',
  {
    projectId: text('project_id').notNull(),
    commitSha: text('commit_sha').notNull(),
    path: text('path').notNull(),
    previousPath: text('previous_path'),
    blobSha: text('blob_sha'),
    action: text('action', { enum: SPEC_REVISION_ACTIONS }),
    restoreFromSha: text('restore_from_sha'),
    summary: text('summary').notNull(),
    author: text('author', { enum: SPEC_REVISION_AUTHORS }).notNull(),
    baseVersion: integer('base_version').notNull(),
    branchSeq: integer('branch_seq'),
    linesAdded: integer('lines_added').notNull().default(0),
    linesDeleted: integer('lines_deleted').notNull().default(0),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.projectId, t.commitSha, t.path] })],
);

export const specApprovals = sqliteTable('spec_approvals', {
  id: text('id').primaryKey(),
  projectId: text('project_id')
    .notNull()
    .references(() => projects.id, { onDelete: 'restrict' }),
  path: text('path').notNull(),
  blobSha: text('blob_sha').notNull(),
  commitSha: text('commit_sha').notNull(),
  basis: text('basis', { enum: SPEC_APPROVAL_BASES }).notNull(),
  reason: text('reason'),
  approvalId: text('approval_id').references(() => approvals.id, { onDelete: 'set null' }),
  ticketId: text('ticket_id').references(() => tickets.id, { onDelete: 'set null' }),
  approvedBy: text('approved_by').references(() => users.id, { onDelete: 'set null' }),
  supersededAt: integer('superseded_at'),
  createdAt: integer('created_at').notNull(),
});

export const releases = sqliteTable('releases', {
  ticketId: text('ticket_id')
    .primaryKey()
    .references(() => tickets.id, { onDelete: 'cascade' }),
  projectId: text('project_id')
    .notNull()
    .references(() => projects.id, { onDelete: 'restrict' }),
  attemptNo: integer('attempt_no').notNull().default(1),
  configJson: text('config_json').notNull(),
  deployTarget: text('deploy_target', { enum: DEPLOY_TARGETS }).notNull(),
  track: text('track', { enum: RELEASE_TRACKS }),
  versionName: text('version_name'),
  versionCode: integer('version_code'),
  tagName: text('tag_name'),
  tagCommitSha: text('tag_commit_sha'),
  tagPushedAt: integer('tag_pushed_at'),
  artifactPath: text('artifact_path'),
  artifactSha256: text('artifact_sha256'),
  userFraction: real('user_fraction'),
  rolloutStatus: text('rollout_status'),
  deployState: text('deploy_state', { enum: DEPLOY_STATES }).notNull().default('not_started'),
  remoteRef: text('remote_ref'),
  verifiedAt: integer('verified_at'),
  updatedAt: integer('updated_at').notNull(),
});

export const releaseManualSteps = sqliteTable('release_manual_steps', {
  id: text('id').primaryKey(),
  ticketId: text('ticket_id')
    .notNull()
    .references(() => releases.ticketId, { onDelete: 'cascade' }),
  instructions: text('instructions').notNull(),
  verifyHint: text('verify_hint').notNull(),
  guideId: text('guide_id'),
  completedAt: integer('completed_at'),
  completedBy: text('completed_by').references(() => users.id, { onDelete: 'set null' }),
  createdAt: integer('created_at').notNull(),
});
