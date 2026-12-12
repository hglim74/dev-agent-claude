import { z } from 'zod';
import { PERSONA_IDS, RELEASE_TRACKS, DEPLOY_TARGETS } from '@devserver/shared';

// 03 7.2절 설정 항목표: 키별 타입·허용 값·허용 계층(G/P/T)·적용 시점.

export type Layer = 'global' | 'project' | 'ticket';
export type ApplyWhen = 'A1' | 'A2' | 'A3' | 'A4' | 'A5' | 'A6' | 'A7';

export interface SettingDef {
  key: string;
  /** null(없음)을 허용하면 스키마 자체가 nullable. 계층 값 null은 항상 "상속". */
  schema: z.ZodType;
  layers: readonly Layer[];
  apply: ApplyWhen;
  /** 변경에 재인증이 필요한 키(03 7.2절: cleanup.*, selfHeal.*) */
  reauth?: boolean;
}

const G: Layer = 'global';
const P: Layer = 'project';
const T: Layer = 'ticket';

const optStr = z.string().min(1).max(100).nullable();
const cmd = z.string().max(2000);
const int = (min: number, max: number) => z.number().int().min(min).max(max);
const num = (min: number, max: number) => z.number().min(min).max(max);
const absPath = z
  .string()
  .min(1)
  .refine((s) => s.startsWith('/'), '절대 경로여야 합니다')
  .refine((s) => !s.split('/').includes('..'), "'..'은 쓸 수 없습니다");
const relPath = z
  .string()
  .min(1)
  .refine((s) => !s.startsWith('/'), '상대 경로여야 합니다')
  .refine((s) => !s.split(/[\\/]/).includes('..'), "'..'은 쓸 수 없습니다");
const pathList = z.array(absPath);

const defs: SettingDef[] = [];
function def(key: string, schema: z.ZodType, layers: Layer[], apply: ApplyWhen, reauth = false) {
  defs.push({ key, schema, layers, apply, reauth });
}

def('model', optStr, [G, P, T], 'A1');
def('planModel', optStr, [G, P, T], 'A1');
def('fallbackModel', optStr, [G, P, T], 'A1');
def('permissionStrategy', z.enum(['bypass', 'auto', 'acceptEdits', 'allowed']), [G, P], 'A1');
def('allowedTools', z.array(z.string().min(1)).min(1), [G, P], 'A1');
def('maxTurns.plan', int(1, 500), [G, P, T], 'A1');
def('maxTurns.step', int(1, 500), [G, P, T], 'A1');
def('maxTurns.spec', int(1, 500), [G, P, T], 'A1');
def('maxBudgetUsd', z.number().positive().nullable(), [G, P, T], 'A1');
def('maxRetries', int(0, 10), [G, P, T], 'A1');
def('maxSteps.impl', int(1, 200), [G, P], 'A1');
def('maxSteps.spec', int(1, 200), [G, P], 'A1');
def('maxLimitWaits', int(0, 100), [G, P], 'A1');
def('onConflict', z.enum(['ask', 'pause', 'auto']), [G, P, T], 'A1');
def('specCrossCheck', z.boolean(), [G, P, T], 'A1');
def('specOptimize', z.boolean(), [G, P, T], 'A1');
def('setupCommand', cmd, [P], 'A2');
def('verifyCommand', cmd, [P], 'A1');
def('testCommand', cmd, [P], 'A1');
def('buildCommand', cmd, [P], 'A1');
def('commandTimeoutMinutes', int(1, 240), [G, P], 'A1');
def('worktreeCopyFiles', z.array(relPath), [P], 'A2');
def('git.defaultBranch', z.string().min(1).max(255), [P], 'A2');
def('git.mergeMode', z.enum(['direct', 'pr']), [P], 'A2');
def('notify.webPush', z.boolean(), [G, P], 'A3');
def('notify.slack', z.boolean(), [G, P], 'A3');
def('notify.slackChannel', z.string().min(1).max(100).nullable(), [G, P], 'A3');
def('deploy.target', z.enum(DEPLOY_TARGETS), [P], 'A4');
def('deploy.packageName', z.string().min(1).max(255).nullable(), [P], 'A4');
def('deploy.track', z.enum(RELEASE_TRACKS), [P], 'A4');
def('deploy.buildCommand', cmd, [P], 'A4');
def('deploy.artifactPath', z.union([z.literal(''), relPath]), [P], 'A4');
def('deploy.versionFile', z.union([z.literal(''), relPath]), [P], 'A4');
def('maxConcurrentRuns', int(1, 8), [G], 'A5');
def('maxConcurrentBuilds', int(1, 4), [G], 'A5');
def('projectsRoot', absPath, [G], 'A5');
def('allowedRoots', pathList.min(1), [G], 'A5');
def('worktreeRoot', absPath, [G], 'A2');
def('logs.runRetentionDays', int(7, 365), [G], 'A5');
def('logs.serverRetentionDays', int(7, 180), [G], 'A5');
def('logs.maxTotalGb', int(1, 100), [G], 'A5');
def('backup.dir', absPath, [G], 'A5');
def('backup.externalDir', absPath.nullable(), [G], 'A5');
def('exclusiveTests', z.boolean(), [P], 'A5');
def('resources.memory.assignGiB', num(0.25, 1024), [G], 'A7');
def('resources.memory.pauseGiB', num(0.25, 1024), [G], 'A7');
def('resources.memory.emergencyGiB', num(0.25, 1024), [G], 'A7');
def('resources.memory.resumeGiB', num(0.25, 1024), [G], 'A7');
def('resources.load.assign', num(0.1, 10), [G], 'A7');
def('resources.load.pause', num(0.1, 10), [G], 'A7');
def('resources.load.resume', num(0.1, 10), [G], 'A7');
def('resources.disk.assignGb', num(1, 500), [G], 'A7');
def('resources.disk.pauseGb', num(1, 500), [G], 'A7');
def('resources.disk.resumeGb', num(1, 500), [G], 'A7');
for (const id of PERSONA_IDS) {
  def(`personas.${id}.instructions`, z.string().max(4000), [G, P], 'A6');
}
def('cleanup.startGb', num(7, 500), [G], 'A7', true);
def('cleanup.targetGb', num(8, 1000), [G], 'A7', true);
def('cleanup.autoDelete', z.boolean(), [G], 'A7', true);
def('cleanup.excludePaths', pathList, [G], 'A7', true);
def('selfHeal.enabled', z.boolean(), [G], 'A7', true);
def('selfHeal.autoApply', z.boolean(), [G], 'A7', true);
def('selfHeal.maxTicketsPerHour', int(1, 20), [G], 'A7', true);
def('selfHeal.maxTicketsPerDay', int(1, 100), [G], 'A7', true);

export const SETTING_DEFS: readonly SettingDef[] = defs;
export const SETTING_DEF_MAP: ReadonlyMap<string, SettingDef> = new Map(
  defs.map((d) => [d.key, d]),
);

export function isSettingKey(key: string): boolean {
  return SETTING_DEF_MAP.has(key);
}

/** 해당 계층에서 설정할 수 있는 키 목록 */
export function keysForLayer(layer: Layer): string[] {
  return defs.filter((d) => d.layers.includes(layer)).map((d) => d.key);
}

export function isKeyAllowedAt(key: string, layer: Layer): boolean {
  return SETTING_DEF_MAP.get(key)?.layers.includes(layer) ?? false;
}

export interface SettingIssue {
  key: string;
  message: string;
}

/** 한 값의 형식 검사. 성공하면 정규화된 값(Zod 결과)을 돌려준다. */
export function validateValue(
  key: string,
  value: unknown,
): { ok: true; value: unknown } | { ok: false; issue: SettingIssue } {
  const d = SETTING_DEF_MAP.get(key);
  if (!d) return { ok: false, issue: { key, message: '알 수 없는 설정 키입니다' } };
  const r = d.schema.safeParse(value);
  if (!r.success) {
    return {
      ok: false,
      issue: { key, message: r.error.issues[0]?.message ?? '값이 올바르지 않습니다' },
    };
  }
  return { ok: true, value: r.data };
}

/**
 * 한 계층에 저장하려는 변경분 검사(키 허용·형식). `null`은 "상속으로 되돌림"이다.
 * 하나라도 어긋나면 전체를 거부한다(03 7.2절: 400으로 전체를 저장하지 않음).
 */
export function validateLayerPatch(
  layer: Layer,
  patch: Record<string, unknown>,
):
  | { ok: true; set: Record<string, unknown>; clear: string[] }
  | { ok: false; issues: SettingIssue[] } {
  const issues: SettingIssue[] = [];
  const set: Record<string, unknown> = {};
  const clear: string[] = [];
  for (const [key, raw] of Object.entries(patch)) {
    if (!isSettingKey(key)) {
      issues.push({ key, message: '알 수 없는 설정 키입니다' });
      continue;
    }
    if (!isKeyAllowedAt(key, layer)) {
      issues.push({ key, message: `${layerLabel(layer)} 계층에서는 바꿀 수 없는 키입니다` });
      continue;
    }
    if (raw === null) {
      clear.push(key);
      continue;
    }
    const r = validateValue(key, raw);
    if (r.ok) set[key] = r.value;
    else issues.push(r.issue);
  }
  return issues.length > 0 ? { ok: false, issues } : { ok: true, set, clear };
}

export function layerLabel(layer: Layer): string {
  return layer === 'global' ? '전역' : layer === 'project' ? '프로젝트' : '티켓';
}

type Num = (k: string) => number;

/** 03 7.2절 여러 키 동시 조건(자원 임계값 순서·정리 기준). 유효 값 전체에 대해 검사한다. */
export function validateCrossKeys(values: Record<string, unknown>): SettingIssue[] {
  const n: Num = (k) => values[k] as number;
  const issues: SettingIssue[] = [];
  const chk = (ok: boolean, key: string, message: string) => {
    if (!ok) issues.push({ key, message });
  };
  chk(
    n('resources.memory.emergencyGiB') < n('resources.memory.pauseGiB') &&
      n('resources.memory.pauseGiB') < n('resources.memory.assignGiB') &&
      n('resources.memory.assignGiB') < n('resources.memory.resumeGiB'),
    'resources.memory',
    'emergencyGiB < pauseGiB < assignGiB < resumeGiB 이어야 합니다',
  );
  chk(
    n('resources.load.resume') < n('resources.load.assign') &&
      n('resources.load.assign') < n('resources.load.pause'),
    'resources.load',
    'resume < assign < pause 이어야 합니다',
  );
  chk(
    n('resources.disk.pauseGb') < n('resources.disk.assignGb') &&
      n('resources.disk.assignGb') < n('resources.disk.resumeGb'),
    'resources.disk',
    'pauseGb < assignGb < resumeGb 이어야 합니다',
  );
  chk(
    n('resources.disk.resumeGb') < n('cleanup.startGb') &&
      n('cleanup.startGb') < n('cleanup.targetGb'),
    'cleanup',
    'resources.disk.resumeGb < cleanup.startGb < cleanup.targetGb 이어야 합니다',
  );
  return issues;
}
