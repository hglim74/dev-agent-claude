import { DEPLOY_TARGETS, PERSONA_IDS, RELEASE_TRACKS } from '@devserver/shared';
import type { SettingItem } from '../api/types';

// 13 5.13절: 설정 화면의 탭 묶음·입력 종류·저장 본문 계산. 화면과 따로 두어 단위 시험한다.

export type ValueKind = 'bool' | 'int' | 'number' | 'text' | 'lines' | 'enum' | 'textarea';

export interface KeyMeta {
  kind: ValueKind;
  /** 빈 입력을 null(없음)로 저장한다 */
  nullable?: boolean;
  options?: readonly string[];
}

const META: Record<string, KeyMeta> = {
  model: { kind: 'text', nullable: true },
  planModel: { kind: 'text', nullable: true },
  fallbackModel: { kind: 'text', nullable: true },
  permissionStrategy: { kind: 'enum', options: ['bypass', 'auto', 'acceptEdits', 'allowed'] },
  allowedTools: { kind: 'lines' },
  maxBudgetUsd: { kind: 'number', nullable: true },
  onConflict: { kind: 'enum', options: ['ask', 'pause', 'auto'] },
  worktreeCopyFiles: { kind: 'lines' },
  'git.mergeMode': { kind: 'enum', options: ['direct', 'pr'] },
  'notify.slackChannel': { kind: 'text', nullable: true },
  'deploy.target': { kind: 'enum', options: DEPLOY_TARGETS },
  'deploy.packageName': { kind: 'text', nullable: true },
  'deploy.track': { kind: 'enum', options: RELEASE_TRACKS },
  allowedRoots: { kind: 'lines' },
  'backup.externalDir': { kind: 'text', nullable: true },
  'cleanup.excludePaths': { kind: 'lines' },
  'resources.memory.assignGiB': { kind: 'number' },
  'resources.memory.pauseGiB': { kind: 'number' },
  'resources.memory.emergencyGiB': { kind: 'number' },
  'resources.memory.resumeGiB': { kind: 'number' },
  'resources.load.assign': { kind: 'number' },
  'resources.load.pause': { kind: 'number' },
  'resources.load.resume': { kind: 'number' },
  'resources.disk.assignGb': { kind: 'number' },
  'resources.disk.pauseGb': { kind: 'number' },
  'resources.disk.resumeGb': { kind: 'number' },
  'cleanup.startGb': { kind: 'number' },
  'cleanup.targetGb': { kind: 'number' },
  'selfHeal.maxTicketsPerHour': { kind: 'int' },
  'selfHeal.maxTicketsPerDay': { kind: 'int' },
};
for (const id of PERSONA_IDS) META[`personas.${id}.instructions`] = { kind: 'textarea' };

export function metaOf(item: Pick<SettingItem, 'key' | 'value' | 'inheritedValue'>): KeyMeta {
  const known = META[item.key];
  if (known) return known;
  const sample = item.value ?? item.inheritedValue;
  if (typeof sample === 'boolean') return { kind: 'bool' };
  if (typeof sample === 'number') return { kind: Number.isInteger(sample) ? 'int' : 'number' };
  if (Array.isArray(sample)) return { kind: 'lines' };
  return { kind: 'text' };
}

// ───────── 탭 묶음 ─────────

export type TabId = string;

export interface TabDef {
  id: TabId;
  keys: readonly string[];
  /** 키 대신 별도 영역을 그리는 탭 */
  custom?: 'general' | 'danger';
}

const PERSONA_KEYS = PERSONA_IDS.map((id) => `personas.${id}.instructions`);

export const PROJECT_TABS: readonly TabDef[] = [
  { id: 'general', keys: [], custom: 'general' },
  {
    id: 'commands',
    keys: ['setupCommand', 'verifyCommand', 'testCommand', 'buildCommand', 'commandTimeoutMinutes'],
  },
  {
    id: 'ai',
    keys: [
      'model',
      'planModel',
      'fallbackModel',
      'permissionStrategy',
      'allowedTools',
      'maxTurns.plan',
      'maxTurns.step',
      'maxTurns.spec',
      'maxBudgetUsd',
      'maxRetries',
      'maxSteps.impl',
      'maxSteps.spec',
      'maxLimitWaits',
      'onConflict',
      'specCrossCheck',
      'specOptimize',
      'exclusiveTests',
      ...PERSONA_KEYS,
    ],
  },
  { id: 'notify', keys: ['notify.webPush', 'notify.slack', 'notify.slackChannel'] },
  {
    id: 'deploy',
    keys: [
      'deploy.target',
      'deploy.packageName',
      'deploy.track',
      'deploy.buildCommand',
      'deploy.artifactPath',
      'deploy.versionFile',
    ],
  },
  { id: 'repo', keys: ['git.defaultBranch', 'git.mergeMode', 'worktreeCopyFiles'] },
  { id: 'danger', keys: [], custom: 'danger' },
];

export const GLOBAL_TABS: readonly TabDef[] = [
  {
    id: 'ai',
    keys: [
      'model',
      'planModel',
      'fallbackModel',
      'permissionStrategy',
      'allowedTools',
      'maxTurns.plan',
      'maxTurns.step',
      'maxTurns.spec',
      'maxBudgetUsd',
      'maxRetries',
      'maxSteps.impl',
      'maxSteps.spec',
      'maxLimitWaits',
      'onConflict',
      'specCrossCheck',
      'specOptimize',
      'commandTimeoutMinutes',
      'maxConcurrentRuns',
      'maxConcurrentBuilds',
      ...PERSONA_KEYS,
    ],
  },
  { id: 'notify', keys: ['notify.webPush', 'notify.slack', 'notify.slackChannel'] },
  {
    id: 'resources',
    keys: [
      'resources.memory.emergencyGiB',
      'resources.memory.pauseGiB',
      'resources.memory.assignGiB',
      'resources.memory.resumeGiB',
      'resources.load.resume',
      'resources.load.assign',
      'resources.load.pause',
      'resources.disk.pauseGb',
      'resources.disk.assignGb',
      'resources.disk.resumeGb',
    ],
  },
  {
    id: 'cleanup',
    keys: ['cleanup.startGb', 'cleanup.targetGb', 'cleanup.autoDelete', 'cleanup.excludePaths'],
  },
  {
    id: 'selfHeal',
    keys: [
      'selfHeal.enabled',
      'selfHeal.autoApply',
      'selfHeal.maxTicketsPerHour',
      'selfHeal.maxTicketsPerDay',
    ],
  },
  {
    id: 'backupLogs',
    keys: [
      'projectsRoot',
      'allowedRoots',
      'worktreeRoot',
      'logs.runRetentionDays',
      'logs.serverRetentionDays',
      'logs.maxTotalGb',
      'backup.dir',
      'backup.externalDir',
    ],
  },
];

/** 자원 탭의 3묶음(대소 관계 안내용) */
export const RESOURCE_GROUPS = ['memory', 'load', 'disk'] as const;
export function resourceGroupOf(key: string): (typeof RESOURCE_GROUPS)[number] | null {
  const m = /^resources\.(memory|load|disk)\./.exec(key);
  return m ? (m[1] as (typeof RESOURCE_GROUPS)[number]) : null;
}

export function itemsForTab(tab: TabDef, items: readonly SettingItem[]): SettingItem[] {
  const byKey = new Map(items.map((i) => [i.key, i]));
  return tab.keys.map((k) => byKey.get(k)).filter((i): i is SettingItem => i !== undefined);
}

// ───────── 값 변환 ─────────

/** 입력란에 보이는 원문 문자열(bool은 'true'/'false') */
export function toRaw(meta: KeyMeta, value: unknown): string {
  if (value === null || value === undefined) return '';
  if (meta.kind === 'lines') return Array.isArray(value) ? value.join('\n') : String(value);
  return String(value);
}

export type ParseResult = { ok: true; value: unknown } | { ok: false; message: string };

export function parseRaw(meta: KeyMeta, raw: string): ParseResult {
  switch (meta.kind) {
    case 'bool':
      return { ok: true, value: raw === 'true' };
    case 'int':
    case 'number': {
      if (raw.trim() === '') {
        return meta.nullable
          ? { ok: true, value: null }
          : { ok: false, message: '숫자를 입력하세요' };
      }
      const n = Number(raw);
      if (!Number.isFinite(n)) return { ok: false, message: '숫자를 입력하세요' };
      if (meta.kind === 'int' && !Number.isInteger(n))
        return { ok: false, message: '정수를 입력하세요' };
      return { ok: true, value: n };
    }
    case 'lines':
      return {
        ok: true,
        value: raw
          .split('\n')
          .map((l) => l.trim())
          .filter((l) => l !== ''),
      };
    case 'text':
      return { ok: true, value: raw === '' && meta.nullable ? null : raw };
    default:
      return { ok: true, value: raw };
  }
}

export function sameValue(a: unknown, b: unknown): boolean {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

export function displayValue(value: unknown, empty = '(비어 있음)'): string {
  if (value === null || value === undefined || value === '') return empty;
  if (Array.isArray(value)) return value.length === 0 ? empty : value.join(', ');
  if (typeof value === 'boolean') return value ? '켜짐' : '꺼짐';
  return String(value);
}

/** 한 항목의 편집 상태: 원문 입력 또는 상속으로 되돌리기 */
export interface Draft {
  raw?: string;
  inherit?: boolean;
}

export interface Change {
  key: string;
  before: unknown;
  after: unknown;
  /** true면 상속(unset) */
  inherit: boolean;
  requiresReauth: boolean;
}

export interface BuildResult {
  set: Record<string, unknown>;
  unset: string[];
  changes: Change[];
  errors: Record<string, string>;
}

/** 편집 상태에서 `PATCH` 본문과 확인 창 목록을 만든다. 바뀌지 않은 키는 보내지 않는다. */
export function buildPatch(
  layer: 'global' | 'project',
  items: readonly SettingItem[],
  drafts: Readonly<Record<string, Draft>>,
): BuildResult {
  const out: BuildResult = { set: {}, unset: [], changes: [], errors: {} };
  for (const item of items) {
    const d = drafts[item.key];
    if (!d) continue;
    if (d.inherit) {
      // 이 계층에 값이 없으면 지울 것이 없다.
      if (item.source !== layer) continue;
      out.unset.push(item.key);
      out.changes.push({
        key: item.key,
        before: item.value,
        after: item.inheritedValue,
        inherit: true,
        requiresReauth: item.requiresReauth,
      });
      continue;
    }
    if (d.raw === undefined) continue;
    const meta = metaOf(item);
    const parsed = parseRaw(meta, d.raw);
    if (!parsed.ok) {
      out.errors[item.key] = parsed.message;
      continue;
    }
    if (sameValue(parsed.value, item.value)) continue;
    out.set[item.key] = parsed.value;
    out.changes.push({
      key: item.key,
      before: item.value,
      after: parsed.value,
      inherit: false,
      requiresReauth: item.requiresReauth,
    });
  }
  return out;
}

/** 서버가 돌려준 `details`를 항목별 오류로 바꾼다(`set.<key>` 접두 허용). */
export function fieldErrorsFrom(
  details: readonly { path: string; message: string }[],
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const d of details) {
    const key = d.path.replace(/^(set|unset)\./, '');
    out[key] = d.message;
  }
  return out;
}
