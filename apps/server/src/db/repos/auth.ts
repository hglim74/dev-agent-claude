import { and, desc, eq, gt, isNull, ne, sql } from 'drizzle-orm';
import { authSessions, secretRefs, users } from '../schema/index.js';
import type { RepoDeps } from './deps.js';

// 07 3.1절 `auth_sessions`·`users`와 `secret_refs`(TOTP 비밀키·복구 코드, 11 6.1절)의 저장 함수.
// 암복호화는 호출하는 쪽(http/auth)이 하고 여기서는 암호문 행만 다룬다.

export type SessionRow = typeof authSessions.$inferSelect;

export function countUsers(deps: RepoDeps): number {
  return (
    deps.db
      .select({ n: sql<number>`count(*)` })
      .from(users)
      .get()?.n ?? 0
  );
}

export function updateUserPassword(deps: RepoDeps, userId: string, passwordHash: string): void {
  deps.db
    .update(users)
    .set({ passwordHash, updatedAt: deps.clock.now() })
    .where(eq(users.id, userId))
    .run();
}

export function insertSession(
  deps: RepoDeps,
  input: {
    userId: string;
    tokenHash: string;
    userAgent: string | null;
    ip: string | null;
    expiresAt: number;
  },
): SessionRow {
  const now = deps.clock.now();
  return deps.db
    .insert(authSessions)
    .values({
      id: deps.ids.next(),
      userId: input.userId,
      tokenHash: input.tokenHash,
      userAgent: input.userAgent,
      ip: input.ip,
      createdAt: now,
      lastSeenAt: now,
      expiresAt: input.expiresAt,
    })
    .returning()
    .get();
}

export function findSessionByTokenHash(deps: RepoDeps, tokenHash: string): SessionRow | undefined {
  return deps.db.select().from(authSessions).where(eq(authSessions.tokenHash, tokenHash)).get();
}

export function getSession(deps: RepoDeps, id: string): SessionRow | undefined {
  return deps.db.select().from(authSessions).where(eq(authSessions.id, id)).get();
}

export function touchSession(deps: RepoDeps, id: string, at: number): void {
  deps.db.update(authSessions).set({ lastSeenAt: at }).where(eq(authSessions.id, id)).run();
}

export function setSessionReauth(deps: RepoDeps, id: string, at: number): void {
  deps.db.update(authSessions).set({ reauthAt: at }).where(eq(authSessions.id, id)).run();
}

/** 폐기되지 않았고 만료·유휴 한도 안인 세션(최근 사용 순). */
export function listActiveSessions(
  deps: RepoDeps,
  userId: string,
  now: number,
  idleMs: number,
): SessionRow[] {
  return deps.db
    .select()
    .from(authSessions)
    .where(
      and(
        eq(authSessions.userId, userId),
        isNull(authSessions.revokedAt),
        gt(authSessions.expiresAt, now),
        gt(authSessions.lastSeenAt, now - idleMs),
      ),
    )
    .orderBy(desc(authSessions.lastSeenAt))
    .all();
}

export function revokeSession(deps: RepoDeps, userId: string, id: string): boolean {
  return (
    deps.db
      .update(authSessions)
      .set({ revokedAt: deps.clock.now() })
      .where(
        and(
          eq(authSessions.id, id),
          eq(authSessions.userId, userId),
          isNull(authSessions.revokedAt),
        ),
      )
      .run().changes === 1
  );
}

/** 사용자의 세션을 모두(또는 `exceptId`만 남기고) 폐기한다. 폐기한 개수를 돌려 준다. */
export function revokeUserSessions(deps: RepoDeps, userId: string, exceptId?: string): number {
  const cond = and(
    eq(authSessions.userId, userId),
    isNull(authSessions.revokedAt),
    exceptId === undefined ? undefined : ne(authSessions.id, exceptId),
  );
  return deps.db.update(authSessions).set({ revokedAt: deps.clock.now() }).where(cond).run()
    .changes;
}

// ---- secret_refs(storage='db') ----

export interface DbSecretRow {
  id: string;
  name: string;
  ciphertext: Buffer;
  nonce: Buffer;
  keyVersion: number;
}

export function getGlobalDbSecret(deps: RepoDeps, name: string): DbSecretRow | undefined {
  const r = deps.db
    .select()
    .from(secretRefs)
    .where(and(eq(secretRefs.name, name), isNull(secretRefs.projectId)))
    .get();
  if (!r || r.ciphertext === null || r.nonce === null || r.keyVersion === null) return undefined;
  return {
    id: r.id,
    name: r.name,
    ciphertext: r.ciphertext,
    nonce: r.nonce,
    keyVersion: r.keyVersion,
  };
}

/** 같은 이름의 행이 있으면 그 행 ID를 유지한 채 암호문만 바꾼다(AAD에 행 ID가 들어가므로). */
export function globalDbSecretId(deps: RepoDeps, name: string): string {
  const r = deps.db
    .select({ id: secretRefs.id })
    .from(secretRefs)
    .where(and(eq(secretRefs.name, name), isNull(secretRefs.projectId)))
    .get();
  return r?.id ?? deps.ids.next();
}

export function putGlobalDbSecret(
  deps: RepoDeps,
  input: { id: string; name: string; ciphertext: Buffer; nonce: Buffer; keyVersion: number },
): void {
  const now = deps.clock.now();
  deps.db
    .insert(secretRefs)
    .values({
      id: input.id,
      projectId: null,
      name: input.name,
      storage: 'db',
      ref: null,
      ciphertext: input.ciphertext,
      nonce: input.nonce,
      keyVersion: input.keyVersion,
      updatedAt: now,
      createdAt: now,
    })
    .onConflictDoUpdate({
      target: secretRefs.id,
      set: {
        ciphertext: input.ciphertext,
        nonce: input.nonce,
        keyVersion: input.keyVersion,
        updatedAt: now,
      },
    })
    .run();
}

export function deleteGlobalDbSecret(deps: RepoDeps, name: string): void {
  deps.db
    .delete(secretRefs)
    .where(and(eq(secretRefs.name, name), isNull(secretRefs.projectId)))
    .run();
}
