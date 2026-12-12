import { and, asc, eq, isNull } from 'drizzle-orm';
import type { WizardArtifactKind, WizardStepKey, WizardStepState } from '@devserver/shared';
import { wizardArtifacts, wizardSteps } from '../schema/index.js';
import type { RepoDeps } from './deps.js';

// 07 3.2절 `wizard_steps`·`wizard_artifacts`: 마법사 단계 상태와 "이번 온보딩이 직접 만든 것" 목록(03 4.1절).

export type WizardStepRow = typeof wizardSteps.$inferSelect;
export type WizardArtifactRow = typeof wizardArtifacts.$inferSelect;

export function ensureWizardSteps(
  deps: RepoDeps,
  projectId: string,
  keys: readonly WizardStepKey[],
  initial: Partial<
    Record<WizardStepKey, { state: WizardStepState; input?: unknown; result?: unknown }>
  > = {},
): void {
  const now = deps.clock.now();
  for (const k of keys) {
    const i = initial[k];
    deps.db
      .insert(wizardSteps)
      .values({
        projectId,
        stepKey: k,
        state: i?.state ?? 'pending',
        inputJson: i?.input === undefined ? null : JSON.stringify(i.input),
        resultJson: i?.result === undefined ? null : JSON.stringify(i.result),
        updatedAt: now,
      })
      .onConflictDoNothing()
      .run();
  }
}

export function listWizardSteps(deps: RepoDeps, projectId: string): WizardStepRow[] {
  return deps.db.select().from(wizardSteps).where(eq(wizardSteps.projectId, projectId)).all();
}

export function getWizardStep(
  deps: RepoDeps,
  projectId: string,
  key: WizardStepKey,
): WizardStepRow | undefined {
  return deps.db
    .select()
    .from(wizardSteps)
    .where(and(eq(wizardSteps.projectId, projectId), eq(wizardSteps.stepKey, key)))
    .get();
}

export interface WizardStepPatch {
  state?: WizardStepState;
  input?: unknown;
  result?: unknown;
  /** `null`이면 지운다 */
  error?: string | null;
}

export function updateWizardStep(
  deps: RepoDeps,
  projectId: string,
  key: WizardStepKey,
  p: WizardStepPatch,
): WizardStepRow | undefined {
  return deps.db
    .update(wizardSteps)
    .set({
      ...(p.state !== undefined ? { state: p.state } : {}),
      ...(p.input !== undefined ? { inputJson: JSON.stringify(p.input) } : {}),
      ...(p.result !== undefined ? { resultJson: JSON.stringify(p.result) } : {}),
      ...(p.error !== undefined ? { error: p.error } : {}),
      updatedAt: deps.clock.now(),
    })
    .where(and(eq(wizardSteps.projectId, projectId), eq(wizardSteps.stepKey, key)))
    .returning()
    .get();
}

export function addWizardArtifact(
  deps: RepoDeps,
  input: { projectId: string; kind: WizardArtifactKind; ref: string; contentSha?: string | null },
): WizardArtifactRow {
  const now = deps.clock.now();
  return deps.db
    .insert(wizardArtifacts)
    .values({
      id: deps.ids.next(),
      projectId: input.projectId,
      kind: input.kind,
      ref: input.ref,
      contentSha: input.contentSha ?? null,
      createdAt: now,
    })
    .returning()
    .get();
}

/** 되돌리지 않은 산출물(만든 순서) */
export function listLiveWizardArtifacts(deps: RepoDeps, projectId: string): WizardArtifactRow[] {
  return deps.db
    .select()
    .from(wizardArtifacts)
    .where(and(eq(wizardArtifacts.projectId, projectId), isNull(wizardArtifacts.revertedAt)))
    .orderBy(asc(wizardArtifacts.createdAt), asc(wizardArtifacts.id))
    .all();
}

export function markWizardArtifactReverted(deps: RepoDeps, id: string): void {
  deps.db
    .update(wizardArtifacts)
    .set({ revertedAt: deps.clock.now() })
    .where(eq(wizardArtifacts.id, id))
    .run();
}
