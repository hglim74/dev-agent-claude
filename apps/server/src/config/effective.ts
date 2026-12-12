import path from 'node:path';
import { eq } from 'drizzle-orm';
import { tickets } from '../db/schema/index.js';
import { listSettings } from '../db/repos/settings.js';
import type { RepoDeps } from '../db/repos/deps.js';
import { buildDefaults, type DefaultsContext, type SettingValues } from './defaults.js';
import { mergeLayers, type EffectiveSettings } from './merge.js';
import { validateCrossKeys, validateLayerPatch, type Layer, type SettingIssue } from './schema.js';
import { isInside, realPathLoose } from './server-env.js';

// 유효 설정 계산: DB의 전역·프로젝트·티켓 행을 읽어 병합하고, run 시작 시 스냅샷으로 직렬화한다.

/** 저장된 행(JSON) 한 계층을 값 맵으로 */
export function rowsToValues(rows: { key: string; valueJson: string }[]): SettingValues {
  const out: SettingValues = {};
  for (const r of rows) out[r.key] = JSON.parse(r.valueJson);
  return out;
}

/** 티켓의 상위 체인(최상위 부모 → 대상). 순환·과도한 깊이는 끊는다. */
export function ticketChainIds(deps: RepoDeps, ticketId: string): string[] {
  const chain: string[] = [];
  const seen = new Set<string>();
  let cur: string | null = ticketId;
  while (cur && !seen.has(cur) && chain.length < 20) {
    seen.add(cur);
    chain.unshift(cur);
    const row: { parentId: string | null } | undefined = deps.db
      .select({ parentId: tickets.parentId })
      .from(tickets)
      .where(eq(tickets.id, cur))
      .get();
    cur = row?.parentId ?? null;
  }
  return chain;
}

export interface EffectiveQuery {
  projectId?: string | null;
  ticketId?: string | null;
}

export function loadEffectiveSettings(
  deps: RepoDeps,
  ctx: DefaultsContext,
  q: EffectiveQuery = {},
): EffectiveSettings {
  const global = rowsToValues(listSettings(deps, { scope: 'global' }));
  const project = q.projectId
    ? rowsToValues(listSettings(deps, { scope: 'project', projectId: q.projectId }))
    : undefined;
  const ticketLayers = q.ticketId
    ? ticketChainIds(deps, q.ticketId).map((id) =>
        rowsToValues(listSettings(deps, { scope: 'ticket', ticketId: id })),
      )
    : [];
  return mergeLayers({ defaults: buildDefaults(ctx), global, project, tickets: ticketLayers });
}

/** run 시작 시 `runs.config_json`에 저장할 스냅샷. 이후 설정 변경은 이 값에 영향이 없다. */
export function snapshotEffective(eff: EffectiveSettings): string {
  const sorted: Record<string, { value: unknown; source: string }> = {};
  for (const key of Object.keys(eff.values).sort()) {
    sorted[key] = { value: eff.values[key], source: eff.sources[key] ?? 'default' };
  }
  return JSON.stringify(sorted);
}

export function parseSnapshot(json: string): EffectiveSettings {
  const raw = JSON.parse(json) as Record<string, { value: unknown; source: string }>;
  const values: SettingValues = {};
  const sources: EffectiveSettings['sources'] = {};
  for (const [k, v] of Object.entries(raw)) {
    values[k] = v.value;
    sources[k] = v.source as EffectiveSettings['sources'][string];
  }
  return { values, sources };
}

// ---- 경로 설정 검사 (SEC-24, 02 7절) ----

export interface PathCheckContext {
  dataRoot: string;
  homeDir: string;
}

/**
 * 유효 값 전체에서 경로 키를 검사한다. 심볼릭 링크는 실제 경로로 풀어 비교한다.
 * - allowedRoots: `/`·홈 전체·~/.config·~/.ssh를 포함하거나 그 자체일 수 없고, dataRoot와
 *   포함 관계일 수도 없다(홈 아래 `project` 같은 하위 폴더는 허용).
 * - projectsRoot는 allowedRoots 안, worktreeRoot는 allowedRoots 밖.
 */
export function validatePathSettings(values: SettingValues, ctx: PathCheckContext): SettingIssue[] {
  const issues: SettingIssue[] = [];
  const dataRoot = realPathLoose(ctx.dataRoot);
  const home = realPathLoose(ctx.homeDir);
  const protectedDirs = [
    realPathLoose(path.join(ctx.homeDir, '.config')),
    realPathLoose(path.join(ctx.homeDir, '.ssh')),
  ];
  const given = values['allowedRoots'] as string[];
  const roots = given.map((r) => realPathLoose(r));
  roots.forEach((root, i) => {
    const hit =
      root === '/' ||
      root === home ||
      isInside(root, home) ||
      protectedDirs.some((d) => isInside(root, d) || isInside(d, root)) ||
      isInside(root, dataRoot) ||
      isInside(dataRoot, root);
    if (hit) {
      issues.push({
        key: 'allowedRoots',
        message: `${given[i]}: 허용할 수 없는 루트입니다(/, 홈, ~/.config, ~/.ssh, dataRoot 포함·하위 금지)`,
      });
    }
  });
  const projectsRoot = realPathLoose(String(values['projectsRoot']));
  if (!roots.some((r) => isInside(r, projectsRoot))) {
    issues.push({ key: 'projectsRoot', message: 'allowedRoots 안의 경로여야 합니다' });
  }
  const worktreeRoot = realPathLoose(String(values['worktreeRoot']));
  if (roots.some((r) => isInside(r, worktreeRoot) || isInside(worktreeRoot, r))) {
    issues.push({ key: 'worktreeRoot', message: 'allowedRoots 밖의 경로여야 합니다' });
  }
  return issues;
}

export type ProposeResult =
  | { ok: true; set: Record<string, unknown>; clear: string[]; effective: EffectiveSettings }
  | { ok: false; issues: SettingIssue[] };

/**
 * 한 계층에 변경분을 저장하기 전 전체 검사: 키 허용·형식 + 병합 결과의 다중 키 조건 + 경로 조건.
 * 하나라도 어긋나면 아무것도 저장하지 않는다(호출부는 ok일 때만 setSetting/clearSetting).
 */
export function proposeLayerChange(
  deps: RepoDeps,
  ctx: DefaultsContext,
  layer: Layer,
  target: { projectId?: string | null; ticketId?: string | null },
  patch: Record<string, unknown>,
): ProposeResult {
  const v = validateLayerPatch(layer, patch);
  if (!v.ok) return v;

  // 변경 후 값: 설정/해제를 반영해 해당 계층만 다시 병합한다.
  const after = mergeAfterChange(deps, ctx, layer, target, v.set, v.clear);
  const issues = [
    ...validateCrossKeys(after.values),
    ...validatePathSettings(after.values, { dataRoot: ctx.dataRoot, homeDir: ctx.homeDir }),
  ];
  if (issues.length > 0) return { ok: false, issues };
  return { ok: true, set: v.set, clear: v.clear, effective: after };
}

function mergeAfterChange(
  deps: RepoDeps,
  ctx: DefaultsContext,
  layer: Layer,
  target: { projectId?: string | null; ticketId?: string | null },
  set: Record<string, unknown>,
  clear: string[],
): EffectiveSettings {
  const global = rowsToValues(listSettings(deps, { scope: 'global' }));
  const project = target.projectId
    ? rowsToValues(listSettings(deps, { scope: 'project', projectId: target.projectId }))
    : undefined;
  const chain = target.ticketId ? ticketChainIds(deps, target.ticketId) : [];
  const ticketLayers = chain.map((id) =>
    rowsToValues(listSettings(deps, { scope: 'ticket', ticketId: id })),
  );
  const patchLayer = (base: SettingValues | undefined): SettingValues => {
    const next = { ...(base ?? {}), ...set };
    for (const k of clear) delete next[k];
    return next;
  };
  if (layer === 'global') {
    return mergeLayers({
      defaults: buildDefaults(ctx),
      global: patchLayer(global),
      project,
      tickets: ticketLayers,
    });
  }
  if (layer === 'project') {
    return mergeLayers({
      defaults: buildDefaults(ctx),
      global,
      project: patchLayer(project),
      tickets: ticketLayers,
    });
  }
  const last = ticketLayers.length - 1;
  if (last >= 0) ticketLayers[last] = patchLayer(ticketLayers[last]);
  return mergeLayers({ defaults: buildDefaults(ctx), global, project, tickets: ticketLayers });
}
