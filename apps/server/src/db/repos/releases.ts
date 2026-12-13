import { and, eq, inArray, isNotNull } from 'drizzle-orm';
import { releaseManualSteps, releases, tickets } from '../schema/index.js';
import type { RepoDeps } from './deps.js';

// 07 3.8절: 릴리즈 입력·버전·태그·산출물 기록(`releases`, 티켓당 1행).

export type ReleaseRow = typeof releases.$inferSelect;
export type CreateReleaseInput = Omit<
  typeof releases.$inferInsert,
  'updatedAt' | 'attemptNo' | 'deployState'
>;

export function createRelease(deps: RepoDeps, input: CreateReleaseInput): ReleaseRow {
  return deps.db
    .insert(releases)
    .values({ ...input, updatedAt: deps.clock.now() })
    .returning()
    .get();
}

export function getRelease(deps: RepoDeps, ticketId: string): ReleaseRow | undefined {
  return deps.db.select().from(releases).where(eq(releases.ticketId, ticketId)).get();
}

export function updateRelease(
  deps: RepoDeps,
  ticketId: string,
  patch: Partial<Omit<typeof releases.$inferInsert, 'ticketId' | 'projectId' | 'updatedAt'>>,
): ReleaseRow | undefined {
  // 7절: updatedAt은 항상 직전 값보다 크게 기록한다(ETag).
  const prev = getRelease(deps, ticketId);
  if (!prev) return undefined;
  const updatedAt = Math.max(deps.clock.now(), prev.updatedAt + 1);
  return deps.db
    .update(releases)
    .set({ ...patch, updatedAt })
    .where(eq(releases.ticketId, ticketId))
    .returning()
    .get();
}

/** 같은 프로젝트의 지난 릴리즈 `version_code` 최댓값(10 4.2절 1항). 취소·반려로 업로드하지 않은 시도는 호출자가 구분한다. */
export function maxVersionCode(
  deps: RepoDeps,
  projectId: string,
  excludeTicketId?: string,
): number | null {
  const rows = deps.db
    .select({ code: releases.versionCode, id: releases.ticketId })
    .from(releases)
    .where(and(eq(releases.projectId, projectId), isNotNull(releases.versionCode)))
    .all();
  const codes = rows.filter((r) => r.id !== excludeTicketId).map((r) => r.code as number);
  return codes.length > 0 ? Math.max(...codes) : null;
}

/** 종료되지 않은 릴리즈 티켓(프로젝트당 1개만 허용, 05 7절) */
export function findOpenReleaseTicketId(deps: RepoDeps, projectId: string): string | undefined {
  const row = deps.db
    .select({ id: tickets.id })
    .from(tickets)
    .where(
      and(
        eq(tickets.projectId, projectId),
        eq(tickets.type, 'release'),
        inArray(tickets.status, [
          'open',
          'versioning',
          'building',
          'testing',
          'release_approval',
          'merging',
          'deploying',
          'manual_step',
        ]),
      ),
    )
    .get();
  return row?.id;
}

export function listReleasesByProject(deps: RepoDeps, projectId: string): ReleaseRow[] {
  return deps.db.select().from(releases).where(eq(releases.projectId, projectId)).all();
}

/** 같은 태그 이름을 쓰는 다른 릴리즈 */
export function findReleaseByTag(deps: RepoDeps, projectId: string, tagName: string) {
  return deps.db
    .select()
    .from(releases)
    .where(and(eq(releases.projectId, projectId), eq(releases.tagName, tagName)))
    .get();
}

/** 보관 기간 판정용: 산출물이 남은 릴리즈와 티켓 상태·종료 시각 */
export function listReleasesWithArtifacts(deps: RepoDeps) {
  return deps.db
    .select({
      ticketId: releases.ticketId,
      projectId: releases.projectId,
      attemptNo: releases.attemptNo,
      artifactPath: releases.artifactPath,
      status: tickets.status,
      completedAt: tickets.completedAt,
    })
    .from(releases)
    .innerJoin(tickets, eq(tickets.id, releases.ticketId))
    .where(isNotNull(releases.artifactPath))
    .all();
}

// ───────── 수동 단계(10 10절): 가이드 본문은 Step 56이 다듬는다. 여기서는 기록만 만든다. ─────────

export type ReleaseManualStepRow = typeof releaseManualSteps.$inferSelect;

export function createReleaseManualStep(
  deps: RepoDeps,
  input: { ticketId: string; guideId: string; instructions: string; verifyHint: string },
): ReleaseManualStepRow {
  return deps.db
    .insert(releaseManualSteps)
    .values({
      id: deps.ids.next(),
      ticketId: input.ticketId,
      guideId: input.guideId,
      instructions: input.instructions,
      verifyHint: input.verifyHint,
      createdAt: deps.clock.now(),
    })
    .returning()
    .get();
}

export function listReleaseManualSteps(deps: RepoDeps, ticketId: string): ReleaseManualStepRow[] {
  return deps.db
    .select()
    .from(releaseManualSteps)
    .where(eq(releaseManualSteps.ticketId, ticketId))
    .all();
}
