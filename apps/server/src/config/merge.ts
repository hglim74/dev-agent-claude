import { SETTING_DEF_MAP, isKeyAllowedAt, type Layer } from './schema.js';
import type { SettingValues } from './defaults.js';

// 02 9.1절: 내장 기본값 → 전역 → 프로젝트 → 티켓(하위 티켓은 상위 티켓 값을 상속).
// 값이 없으면(null) 상위 계층 값을 상속하고, 유효 값과 출처 계층을 함께 돌려준다.

export type SettingSource = 'default' | Layer;

export interface MergeInput {
  defaults: SettingValues;
  global?: SettingValues;
  project?: SettingValues;
  /** 최상위 부모 티켓 → … → 대상 티켓 순. 뒤가 앞을 덮어쓴다. */
  tickets?: readonly SettingValues[];
}

export interface EffectiveSettings {
  values: SettingValues;
  sources: Record<string, SettingSource>;
}

/**
 * 계층 병합. 해당 계층에서 허용되지 않는 키(예: 티켓 계층의 `permissionStrategy`)와
 * 알 수 없는 키는 저장돼 있어도 무시한다(티켓 재정의는 계층 T 키만, 03 7.2절).
 * 계층 값이 `null`/`undefined`이면 상속이다.
 */
export function mergeLayers(input: MergeInput): EffectiveSettings {
  const values: SettingValues = { ...input.defaults };
  const sources: Record<string, SettingSource> = {};
  for (const key of Object.keys(values)) sources[key] = 'default';

  const apply = (layer: Layer, layerValues: SettingValues | undefined) => {
    if (!layerValues) return;
    for (const [key, value] of Object.entries(layerValues)) {
      if (!SETTING_DEF_MAP.has(key) || !isKeyAllowedAt(key, layer)) continue;
      if (value === null || value === undefined) continue;
      values[key] = value;
      sources[key] = layer;
    }
  };

  apply('global', input.global);
  apply('project', input.project);
  for (const t of input.tickets ?? []) apply('ticket', t);
  return { values, sources };
}

/** 경로 키로 한 값을 읽는 도우미(시험·호출부 편의). */
export function getEffective<T>(eff: EffectiveSettings, key: string): T {
  if (!(key in eff.values)) throw new Error(`알 수 없는 설정 키: ${key}`);
  return eff.values[key] as T;
}
