import { and, eq } from 'drizzle-orm';
import { secretRefs } from '../schema/index.js';
import type { RepoDeps } from './deps.js';

// 07 3.4절 `secret_refs`: 프로젝트 비밀정보(12 4.4절). 전역 행의 저장 함수는 `auth.ts`에 있다.

export type SecretRefRow = typeof secretRefs.$inferSelect;

export function listProjectSecretRefs(deps: RepoDeps, projectId: string): SecretRefRow[] {
  return deps.db.select().from(secretRefs).where(eq(secretRefs.projectId, projectId)).all();
}

export function listGlobalSecretRefs(deps: RepoDeps): SecretRefRow[] {
  return deps.db
    .select()
    .from(secretRefs)
    .all()
    .filter((r) => r.projectId === null);
}

export function getProjectSecretRef(
  deps: RepoDeps,
  projectId: string,
  name: string,
): SecretRefRow | undefined {
  return deps.db
    .select()
    .from(secretRefs)
    .where(and(eq(secretRefs.projectId, projectId), eq(secretRefs.name, name)))
    .get();
}

/** 같은 이름의 행이 있으면 그 행 ID를 유지한다(AAD에 행 ID가 들어간다). */
export function projectSecretId(deps: RepoDeps, projectId: string, name: string): string {
  return getProjectSecretRef(deps, projectId, name)?.id ?? deps.ids.next();
}

export function putProjectDbSecret(
  deps: RepoDeps,
  input: {
    id: string;
    projectId: string;
    name: string;
    ciphertext: Buffer;
    nonce: Buffer;
    keyVersion: number;
  },
): void {
  const now = deps.clock.now();
  deps.db
    .insert(secretRefs)
    .values({
      id: input.id,
      projectId: input.projectId,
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

export function deleteProjectSecretRef(deps: RepoDeps, projectId: string, name: string): boolean {
  return (
    deps.db
      .delete(secretRefs)
      .where(and(eq(secretRefs.projectId, projectId), eq(secretRefs.name, name)))
      .run().changes === 1
  );
}
