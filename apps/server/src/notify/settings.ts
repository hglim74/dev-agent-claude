import { getEffective, loadEffectiveSettings, type DefaultsContext } from '../config/index.js';
import type { RepoDeps } from '../db/repos/index.js';
import type { NotifySettings } from './service.js';

/** 프로젝트(없으면 전역)의 유효 설정에서 `notify.*`를 읽는다(03 7.2절 계층 병합). */
export function notifySettingsReader(
  repo: RepoDeps,
  ctx: DefaultsContext,
): (projectId: string | null) => NotifySettings {
  return (projectId) => {
    const eff = loadEffectiveSettings(repo, ctx, { projectId });
    return {
      webPush: getEffective<boolean>(eff, 'notify.webPush'),
      slack: getEffective<boolean>(eff, 'notify.slack'),
      slackChannel: getEffective<string | null>(eff, 'notify.slackChannel'),
    };
  };
}
