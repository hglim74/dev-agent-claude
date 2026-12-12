import { createHash } from 'node:crypto';
import type { GitCli } from '../adapters/git/index.js';
import {
  SETTING_DEFS,
  SETTING_DEF_MAP,
  buildDefaults,
  isKeyAllowedAt,
  mergeLayers,
  proposeLayerChange,
  rowsToValues,
  ticketChainIds,
  type ApplyWhen,
  type DefaultsContext,
  type Layer,
  type SettingSource,
  type SettingValues,
} from '../config/index.js';
import {
  appendAudit,
  clearSetting,
  getTicket,
  listSettings,
  setSetting,
  type ProjectRow,
  type RepoDeps,
} from '../db/repos/index.js';
import type { Db } from '../db/client.js';
import {
  SYSTEM_LOCKED_SETTINGS,
  SYSTEM_REAUTH_KEYS,
  isServerControlCommand,
  isSystemLockedSetting,
} from '../engine/system-project.js';
import type { EventBus } from '../events/bus.js';
import { svcError, type ServiceErrorDetail } from './errors.js';

// 12 4.4절·03 7절(FR-PRJ-5, FR-PRJ-18·19): 설정 조회·수정. 계층(전역·프로젝트·티켓)별로 같은 흐름을 쓴다.

export interface SettingItem {
  key: string;
  value: unknown;
  source: SettingSource;
  /** 이 계층 값을 지우면(상속) 적용될 값 */
  inheritedValue: unknown;
  overridable: boolean;
  applies: ApplyWhen;
  requiresReauth: boolean;
  /** 기본 프로젝트의 고정 값 */
  locked: boolean;
}

export interface SettingsView {
  items: SettingItem[];
  /** `ETag` 값(따옴표 제외 전의 원값) */
  etag: string;
}

export interface SettingsActor {
  userId: string | null;
  ip: string | null;
}

export interface SettingsTarget {
  layer: Layer;
  projectId?: string | null;
  ticketId?: string | null;
}

/** 12 4.4절 `재인증*` 대상 키 */
const REAUTH_KEYS = new Set<string>([
  'setupCommand',
  'verifyCommand',
  'testCommand',
  'buildCommand',
  'deploy.buildCommand',
  'permissionStrategy',
  'allowedTools',
  'allowedRoots',
  'worktreeRoot',
  'worktreeCopyFiles',
  'backup.dir',
  'backup.externalDir',
]);
const PATH_KEYS = new Set(['allowedRoots', 'projectsRoot', 'worktreeRoot']);

export function settingRequiresReauth(
  key: string,
  project?: Pick<ProjectRow, 'isSystem'>,
): boolean {
  if (REAUTH_KEYS.has(key)) return true;
  if (SETTING_DEF_MAP.get(key)?.reauth) return true;
  return project?.isSystem === 1 && (SYSTEM_REAUTH_KEYS as readonly string[]).includes(key);
}

export interface SettingsServiceOptions {
  repo: RepoDeps;
  bus: EventBus;
  ctx: DefaultsContext;
  git: GitCli;
}

export class SettingsService {
  constructor(private readonly o: SettingsServiceOptions) {}

  private layerValues(target: SettingsTarget): SettingValues {
    if (target.layer === 'global')
      return rowsToValues(listSettings(this.o.repo, { scope: 'global' }));
    if (target.layer === 'project') {
      return rowsToValues(
        listSettings(this.o.repo, { scope: 'project', projectId: target.projectId ?? '' }),
      );
    }
    return rowsToValues(
      listSettings(this.o.repo, { scope: 'ticket', ticketId: target.ticketId ?? '' }),
    );
  }

  /** 계층의 저장 행으로 만든 ETag: 값·`updated_at`이 바뀌면 달라진다. */
  etagOf(target: SettingsTarget): string {
    const rows =
      target.layer === 'global'
        ? listSettings(this.o.repo, { scope: 'global' })
        : target.layer === 'project'
          ? listSettings(this.o.repo, { scope: 'project', projectId: target.projectId ?? '' })
          : listSettings(this.o.repo, { scope: 'ticket', ticketId: target.ticketId ?? '' });
    const h = createHash('sha256');
    for (const r of [...rows].sort((a, b) => a.key.localeCompare(b.key))) {
      h.update(`${r.key}\0${r.valueJson}\0${r.updatedAt}\n`);
    }
    return h.digest('hex').slice(0, 24);
  }

  private merged(target: SettingsTarget, skipOwn: boolean) {
    const r = this.o.repo;
    const defaults = buildDefaults(this.o.ctx);
    const global =
      skipOwn && target.layer === 'global'
        ? undefined
        : rowsToValues(listSettings(r, { scope: 'global' }));
    const project =
      target.layer === 'global' || !target.projectId
        ? undefined
        : skipOwn && target.layer === 'project'
          ? undefined
          : rowsToValues(listSettings(r, { scope: 'project', projectId: target.projectId }));
    let tickets: SettingValues[] = [];
    if (target.layer === 'ticket' && target.ticketId) {
      const chain = ticketChainIds(r, target.ticketId);
      const use = skipOwn ? chain.slice(0, -1) : chain;
      tickets = use.map((id) => rowsToValues(listSettings(r, { scope: 'ticket', ticketId: id })));
    }
    return mergeLayers({ defaults, global, project, tickets });
  }

  view(target: SettingsTarget, project?: ProjectRow): SettingsView {
    const eff = this.merged(target, false);
    const inherited = this.merged(target, true);
    const system = project?.isSystem === 1;
    const items: SettingItem[] = SETTING_DEFS.filter((d) => d.layers.includes(target.layer)).map(
      (d) => {
        const locked = system && isSystemLockedSetting(d.key);
        const fixed = SYSTEM_LOCKED_SETTINGS[d.key];
        return {
          key: d.key,
          value: locked && fixed !== undefined ? fixed : eff.values[d.key],
          source: locked ? 'default' : (eff.sources[d.key] ?? 'default'),
          inheritedValue: inherited.values[d.key],
          overridable: d.layers.includes(target.layer),
          applies: d.apply,
          requiresReauth: settingRequiresReauth(d.key, project),
          locked,
        };
      },
    );
    return { items, etag: this.etagOf(target) };
  }

  /** 변경이 재인증을 요구하는가(키 이름만으로 판정) */
  needsReauth(keys: string[], project?: ProjectRow): boolean {
    return keys.some((k) => settingRequiresReauth(k, project));
  }

  /**
   * 설정 변경. 하나라도 어긋나면 전체를 저장하지 않는다(FR-PRJ-5).
   * 순서: 키 허용(400) → 기본 프로젝트 고정(409) → 재인증 콜백 → 값·조건 검사(400) → 저장.
   */
  async patch(
    target: SettingsTarget,
    body: { set: Record<string, unknown>; unset: string[] },
    actor: SettingsActor,
    opts: { project?: ProjectRow; assertReauth?: () => void } = {},
  ): Promise<SettingsView> {
    const keys = [...Object.keys(body.set), ...body.unset];
    const project = opts.project;
    const system = project?.isSystem === 1;

    const notAllowed: ServiceErrorDetail[] = [];
    for (const k of keys) {
      if (!SETTING_DEF_MAP.has(k))
        notAllowed.push({ path: k, message: '알 수 없는 설정 키입니다' });
      else if (!isKeyAllowedAt(k, target.layer)) {
        notAllowed.push({ path: k, message: '이 계층에서는 바꿀 수 없는 키입니다' });
      }
    }
    if (notAllowed.length > 0) {
      throw svcError('key_not_allowed', '바꿀 수 없는 설정 키가 있습니다.', {
        details: notAllowed,
      });
    }

    if (system) {
      const locked = keys.filter((k) => {
        if (!isSystemLockedSetting(k)) return false;
        // 고정 값과 같은 값으로 지정하는 것은 변경이 아니다.
        return !(k in body.set && body.set[k] === SYSTEM_LOCKED_SETTINGS[k]);
      });
      if (locked.length > 0) {
        throw svcError('system_project', '기본 프로젝트의 고정 값은 바꿀 수 없습니다.', {
          details: locked.map((k) => ({ path: k, message: '기본 프로젝트 고정 값' })),
        });
      }
    }

    if (this.needsReauth(keys, project)) opts.assertReauth?.();

    const patch: Record<string, unknown> = { ...body.set };
    for (const k of body.unset) patch[k] = null;
    const nulls = Object.entries(body.set)
      .filter(([, v]) => v === null)
      .map(([path]) => ({
        path,
        message: '값을 지우려면 unset을 쓰세요(null 설정은 쓰지 않습니다)',
      }));
    if (nulls.length > 0) {
      throw svcError('validation_failed', '입력값이 올바르지 않습니다.', { details: nulls });
    }

    const r = proposeLayerChange(
      this.o.repo,
      this.o.ctx,
      target.layer,
      { projectId: target.projectId ?? null, ticketId: target.ticketId ?? null },
      patch,
    );
    if (!r.ok) {
      const details = r.issues.map((i) => ({ path: i.key, message: i.message }));
      const pathOnly = r.issues.every((i) => PATH_KEYS.has(i.key));
      throw svcError(
        pathOnly ? 'path_denied' : 'validation_failed',
        '설정 값이 올바르지 않습니다.',
        {
          details,
        },
      );
    }

    if (system) {
      for (const k of ['setupCommand', 'verifyCommand', 'testCommand', 'buildCommand'] as const) {
        const v = r.set[k];
        if (typeof v === 'string' && isServerControlCommand(v)) {
          throw svcError('command_denied', '서버를 재시작·중지하는 명령은 쓸 수 없습니다.', {
            details: [{ path: k, message: 'systemctl … devserver 명령 거부(15 10절)' }],
          });
        }
      }
    }
    if (target.layer === 'project' && project) await this.checkProjectConditions(project, r);

    const before = this.layerValues(target);
    this.o.repo.db.transaction((tx) => {
      const d: RepoDeps = { ...this.o.repo, db: tx as unknown as Db };
      const st = {
        scope: target.layer,
        projectId: target.projectId ?? null,
        ticketId: target.ticketId ?? null,
      };
      for (const [k, v] of Object.entries(r.set)) setSetting(d, st, k, v, actor.userId);
      for (const k of r.clear) clearSetting(d, st, k);
      appendAudit(d, {
        actorType: 'admin',
        actorId: actor.userId,
        action: 'settings.update',
        targetType: `settings.${target.layer}`,
        targetId: target.projectId ?? target.ticketId ?? 'global',
        projectId: target.projectId ?? null,
        before: pick(before, [...Object.keys(r.set), ...r.clear]),
        after: { set: r.set, unset: r.clear },
        result: 'success',
        ip: actor.ip,
      });
    });
    this.o.bus.publish({
      type: 'settings.updated',
      projectId: target.projectId ?? null,
      ticketId: target.ticketId ?? null,
      data: { layer: target.layer, keys: [...Object.keys(r.set), ...r.clear] },
    });
    return this.view(target, project);
  }

  /** `git.defaultBranch` 존재, `git.mergeMode=pr`의 GitHub 원격 필요 조건 */
  private async checkProjectConditions(
    project: ProjectRow,
    r: { set: Record<string, unknown>; clear: string[]; effective: { values: SettingValues } },
  ): Promise<void> {
    const branch = r.set['git.defaultBranch'];
    if (typeof branch === 'string') {
      const ok = await this.o.git.run(
        project.folderPath,
        ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`],
        { allowFailure: true },
      );
      if (ok.code !== 0) {
        throw svcError('branch_not_found', `브랜치 ${branch}이(가) 저장소에 없습니다.`, {
          details: [{ path: 'git.defaultBranch', message: '존재하지 않는 브랜치' }],
        });
      }
    }
    if (r.effective.values['git.mergeMode'] === 'pr' && 'git.mergeMode' in r.set) {
      if (project.githubOwner === null || project.githubRepo === null) {
        throw svcError('github_required', 'pr 방식은 GitHub 원격 저장소가 필요합니다.', {
          details: [{ path: 'git.mergeMode', message: 'GitHub 원격 미연결' }],
        });
      }
    }
  }

  ticketSettingsClosed(ticketId: string): boolean {
    const t = getTicket(this.o.repo, ticketId);
    return !t || t.status === 'done' || t.status === 'canceled';
  }
}

function pick(values: SettingValues, keys: string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of keys) out[k] = k in values ? values[k] : null;
  return out;
}
