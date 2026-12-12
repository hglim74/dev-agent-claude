import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';

// 07 3.1절·3.2절(비밀정보). SQL(migrations/)이 단일 출처이고, 이 정의는 타입 있는 질의용이다.
// 열 이름 일치는 schema.test.ts가 PRAGMA table_info와 대조해 확인한다.

export const users = sqliteTable('users', {
  id: text('id').primaryKey(),
  username: text('username').notNull(),
  passwordHash: text('password_hash').notNull(),
  role: text('role', { enum: ['admin'] })
    .notNull()
    .default('admin'),
  disabledAt: integer('disabled_at'),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
});

export const authSessions = sqliteTable('auth_sessions', {
  id: text('id').primaryKey(),
  userId: text('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  tokenHash: text('token_hash').notNull(),
  userAgent: text('user_agent'),
  ip: text('ip'),
  createdAt: integer('created_at').notNull(),
  lastSeenAt: integer('last_seen_at').notNull(),
  expiresAt: integer('expires_at').notNull(),
  revokedAt: integer('revoked_at'),
  reauthAt: integer('reauth_at'),
});

export const serverState = sqliteTable('server_state', {
  key: text('key').primaryKey(),
  valueJson: text('value_json').notNull(),
  updatedAt: integer('updated_at').notNull(),
});

export const idempotencyKeys = sqliteTable('idempotency_keys', {
  userId: text('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  key: text('key').notNull(),
  method: text('method').notNull(),
  path: text('path').notNull(),
  bodyHash: text('body_hash').notNull(),
  statusCode: integer('status_code'),
  responseJson: text('response_json'),
  createdAt: integer('created_at').notNull(),
});
