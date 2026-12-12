import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  SupplementInputSchema,
  type ImportStartRequest,
  type ProjectStack,
  type SupplementInput,
  type SupplementItem,
  type WizardStepKey,
} from '@devserver/shared';
import type { AiAdapter } from '../adapters/ai/claude-adapter.js';
import { createGithubRepo, parseRemoteUrl, type GhCli } from '../adapters/git/index.js';
import type { GitCli } from '../adapters/git/index.js';
import type { LockProbe } from '../adapters/process/flock.js';
import { portRangeOfSlot } from '../queue/test-ports.js';
import {
  isInside,
  loadEffectiveSettings,
  realPathLoose,
  type DefaultsContext,
} from '../config/index.js';
import {
  addWizardArtifact,
  appendAudit,
  appendTicketEvent,
  createAiSession,
  createProject,
  createTicket,
  enqueueJob,
  ensureWizardSteps,
  findProjectBySlug,
  findProjectByPrefix,
  finishJob,
  finishRun,
  getProject,
  getWizardStep,
  listLiveWizardArtifacts,
  listProjects,
  listWizardSteps,
  markJobRunning,
  markWizardArtifactReverted,
  setProjectRemote,
  startRun,
  updateWizardStep,
  type ProjectRow,
  type RepoDeps,
  type WizardArtifactRow,
} from '../db/repos/index.js';
import { and, eq } from 'drizzle-orm';
import { tickets } from '../db/schema/index.js';
import { checkProjectFolder } from '../engine/project-check.js';
import { detectLimit } from '../engine/limit-detect.js';
import {
  ImportPathError,
  checkImportPath,
  detectImport,
  type ImportDetectResult,
} from '../engine/import-detect.js';
import { isSecretPath, ALWAYS_EXCLUDED } from '../engine/git/commit.js';
import type { EventBus } from '../events/bus.js';
import { assembleFirstPrompt } from '../prompts/assemble.js';
import { buildStandardFiles, gitignoreLinesFor } from '../templates/standard-project/index.js';
import { svcError } from './errors.js';
import type { OnboardingService, WizardStepDto } from './onboarding.js';
import type { Actor, ProjectService } from './project-service.js';
import type { SettingsService } from './settings-service.js';
import type { TicketCore } from './ticket-core.js';

// 03 6절·12 4.3절: 기존 폴더 import. 폴더를 옮기거나 지우지 않고(ND-1~6) 등록한다.
// 4단계(보완) 실행 전에는 대상 폴더에 아무것도 쓰지 않고, 서버가 추가한 것만 `wizard_artifacts`에 남겨 되돌린다.

export const IMPORT_STEPS = [
  'select',
  'detect',
  'confirm',
  'supplement',
  'finish',
] as const satisfies readonly WizardStepKey[];

export const IMPORT_COMMIT_MESSAGE = 'chore: devserver import';

export interface ImportOptions {
  repo: RepoDeps;
  bus: EventBus;
  dataRoot: string;
  ctx: DefaultsContext;
  git: GitCli;
  gh: GhCli;
  lockProbe: LockProbe;
  core: TicketCore;
  projects: ProjectService;
  settings: SettingsService;
  onboarding: OnboardingService;
  /** 서버 설치 폴더(실행본·시스템 저장소) */
  installDirs: readonly string[];
  ai?: AiAdapter | undefined;
}

export interface DirectoryListing {
  path: string;
  parent: string | null;
  entries: { name: string; path: string; isGitRepo: boolean; registeredProjectId: string | null }[];
}

export interface SupplementFile {
  path: string;
  action: 'create' | 'append';
  content: string;
}

class StepFailure extends Error {}

const sha = (s: string | Buffer): string => createHash('sha256').update(s).digest('hex');
const json = (s: string | null): unknown => (s === null ? null : JSON.parse(s));
const ITEM_ORDER: readonly SupplementItem[] = [
  'git_init',
  'gitignore',
  'standard_files',
  'claude_md',
  'github_repo',
];

interface ItemResult {
  state: 'done' | 'failed';
  message?: string;
}

interface SupplementResult {
  items: Partial<Record<SupplementItem, ItemResult>>;
  warnings: string[];
  committed: string | null;
  claudeMdDraft?: string | null;
  draftRunId?: string | null;
}

export class ImportService {
  private readonly busy = new Map<
    string,
    { key: string; abort: AbortController; done: Promise<void> }
  >();

  constructor(private readonly o: ImportOptions) {}

  async idle(): Promise<void> {
    await Promise.all([...this.busy.values()].map((b) => b.done));
  }

  // ---- 경로·목록 ----

  private allowedRoots(): string[] {
    const eff = loadEffectiveSettings(this.o.repo, this.o.ctx);
    return (eff.values['allowedRoots'] as string[]).map((r) => realPathLoose(r));
  }

  private pathContext() {
    return {
      allowedRoots: this.allowedRoots(),
      dataRoot: this.o.dataRoot,
      installDirs: this.o.installDirs,
      registeredFolders: listProjects(this.o.repo).map((p) => p.folderPath),
    };
  }

  private checkPath(input: string): string {
    try {
      return checkImportPath(input, this.pathContext());
    } catch (e) {
      if (e instanceof ImportPathError) throw svcError(e.code, e.message);
      throw e;
    }
  }

  /** `GET /system/directories`: `allowedRoots` 안의 폴더만 */
  directories(input: string | undefined): DirectoryListing {
    const roots = this.allowedRoots();
    let real: string;
    if (input === undefined) {
      const first = roots[0];
      if (!first) throw svcError('path_denied', '허용 루트가 없습니다.');
      real = first;
    } else {
      if (input.includes('\0') || !path.isAbsolute(input)) {
        throw svcError('path_denied', '절대 경로를 입력하세요.');
      }
      try {
        real = fs.realpathSync(input);
      } catch {
        throw svcError('path_denied', '폴더를 찾을 수 없습니다.');
      }
    }
    if (!roots.some((r) => isInside(r, real))) {
      throw svcError('path_denied', '허용 루트(allowedRoots) 밖의 폴더입니다.');
    }
    let names: fs.Dirent[];
    try {
      names = fs.readdirSync(real, { withFileTypes: true });
    } catch {
      throw svcError('path_denied', '폴더를 읽을 수 없습니다.');
    }
    const registered = new Map(
      listProjects(this.o.repo).map((p) => [realPathLoose(p.folderPath), p.id]),
    );
    const entries = names
      .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
      .map((e) => {
        const abs = path.join(real, e.name);
        let isGit = false;
        try {
          isGit = fs.lstatSync(path.join(abs, '.git')).isDirectory();
        } catch {
          isGit = false;
        }
        return {
          name: e.name,
          path: abs,
          isGitRepo: isGit,
          registeredProjectId: registered.get(realPathLoose(abs)) ?? null,
        };
      })
      .sort((a, b) => a.name.localeCompare(b.name));
    const parentDir = path.dirname(real);
    const parent = roots.some((r) => r !== real && isInside(r, real)) ? parentDir : null;
    return { path: real, parent, entries };
  }

  // ---- 2단계: 자동 감지 (읽기 전용) ----

  async detect(input: string): Promise<ImportDetectResult> {
    const real = this.checkPath(input);
    try {
      return await detectImport({ git: this.o.git, lockProbe: this.o.lockProbe }, real);
    } catch (e) {
      if (e instanceof ImportPathError) throw svcError(e.code, e.message);
      throw e;
    }
  }

  // ---- 3단계: 확인·등록(DB에만 기록) ----

  async start(
    body: ImportStartRequest,
    actor: Actor,
  ): Promise<{
    project: ProjectRow;
    setupTicket: { id: string; key: string };
    steps: WizardStepDto[];
  }> {
    const real = this.checkPath(body.path);
    if (findProjectBySlug(this.o.repo, body.slug)) {
      throw svcError('slug_taken', '이미 사용 중인 slug입니다.', {
        details: [{ path: 'slug', message: '중복' }],
      });
    }
    if (findProjectByPrefix(this.o.repo, body.ticketPrefix)) {
      throw svcError('prefix_taken', '이미 사용 중인 티켓키 접두어입니다.', {
        details: [{ path: 'ticketPrefix', message: '중복' }],
      });
    }
    // 읽기 전용 재감지: 상위 폴더가 저장소면 거부하고 원격 정보를 채운다.
    let detected: ImportDetectResult;
    try {
      detected = await detectImport({ git: this.o.git, lockProbe: this.o.lockProbe }, real);
    } catch (e) {
      if (e instanceof ImportPathError) throw svcError(e.code, e.message);
      throw e;
    }
    const d = detected.detected;
    const set = { ...body.set };
    if ('git.defaultBranch' in set) {
      throw svcError('validation_failed', '기본 브랜치는 defaultBranch로 보냅니다.', {
        details: [{ path: 'set.git.defaultBranch', message: 'defaultBranch 필드를 쓰세요' }],
      });
    }
    const out = this.o.core.tx((r) => {
      const project = createProject(r, {
        slug: body.slug,
        ticketPrefix: body.ticketPrefix,
        name: body.name,
        description: body.description,
        stack: body.stack,
        folderPath: real,
        status: 'setup',
        createdVia: 'import',
        originUrl: d.originUrl,
        githubOwner: d.github?.owner ?? null,
        githubRepo: d.github?.repo ?? null,
      });
      const t = createTicket(r, {
        projectId: project.id,
        type: 'setup',
        title: `${body.name} 프로젝트 가져오기`,
        description: '기존 폴더 import 진행 티켓입니다. 마법사를 완료하거나 취소하면 종료됩니다.',
        origin: 'system',
        createdBy: actor.userId,
      });
      this.o.core.systemComment(r, t.id, `${t.key} 설정 티켓이 생성되었습니다.`, 'note', {
        event: 'created',
      });
      appendTicketEvent(r, {
        ticketId: t.id,
        kind: 'transition',
        actor: 'human',
        event: 'create',
        toValue: 'open/none/-',
        userId: actor.userId,
      });
      ensureWizardSteps(r, project.id, IMPORT_STEPS, {
        select: { state: 'done', input: { path: body.path }, result: { folderPath: real } },
        detect: { state: 'done', result: detected },
        confirm: { state: 'done', input: { ...body, path: real }, result: { folderPath: real } },
      });
      appendAudit(r, {
        actorType: 'admin',
        actorId: actor.userId,
        action: 'project.import_start',
        targetType: 'project',
        targetId: project.id,
        projectId: project.id,
        before: null,
        after: { slug: body.slug, stack: body.stack, folderPath: real },
        result: 'success',
        ip: actor.ip,
      });
      return { project, setupTicket: { id: t.id, key: t.key } };
    });
    if (Object.keys(set).length > 0) {
      try {
        await this.o.settings.patch(
          { layer: 'project', projectId: out.project.id },
          { set, unset: [] },
          { userId: actor.userId, ip: actor.ip },
          { project: out.project },
        );
      } catch (e) {
        // 설정이 틀리면 등록을 되돌린다(DB 기록만 있었으므로 폴더에는 영향이 없다).
        this.o.onboarding.abandonSetup(out.project, actor, 'project.import_cancel', {
          reason: 'invalid_settings',
        });
        throw e;
      }
    }
    this.o.bus.publish({ type: 'project.updated', projectId: out.project.id });
    return { ...out, steps: this.steps(out.project) };
  }

  // ---- 조회 ----

  private importProject(ref: string): ProjectRow {
    const p = this.o.projects.resolve(ref);
    if (p.status !== 'setup' || p.createdVia !== 'import') {
      throw svcError(
        'invalid_project_status',
        '설정 중인 가져오기 프로젝트만 마법사를 쓸 수 있습니다.',
      );
    }
    return p;
  }

  private dto(r: {
    stepKey: WizardStepKey;
    state: WizardStepDto['state'];
    inputJson: string | null;
    resultJson: string | null;
    error: string | null;
    updatedAt: number;
  }): WizardStepDto {
    return {
      stepKey: r.stepKey,
      state: r.state,
      input: json(r.inputJson),
      result: json(r.resultJson),
      error: r.error,
      updatedAt: r.updatedAt,
    };
  }

  steps(p: ProjectRow): WizardStepDto[] {
    const rows = new Map(listWizardSteps(this.o.repo, p.id).map((r) => [r.stepKey, r]));
    return IMPORT_STEPS.flatMap((k) => {
      const r = rows.get(k);
      return r ? [this.dto(r)] : [];
    });
  }

  private step(p: ProjectRow, key: WizardStepKey): WizardStepDto {
    const r = getWizardStep(this.o.repo, p.id, key);
    if (!r) throw svcError('not_found', '마법사 단계를 찾을 수 없습니다.');
    return this.dto(r);
  }

  private setupTicketId(p: ProjectRow): string | null {
    return (
      this.o.repo.db
        .select()
        .from(tickets)
        .where(and(eq(tickets.projectId, p.id), eq(tickets.type, 'setup')))
        .get()?.id ?? null
    );
  }

  async get(ref: string): Promise<{
    mode: 'import';
    steps: WizardStepDto[];
    toolWarnings: string[];
    setupTicketId: string | null;
    supplement: { result: unknown };
  }> {
    const p = this.importProject(ref);
    const warnings: string[] = [];
    const g = await this.o.git
      .run(this.o.dataRoot, ['--version'], { allowFailure: true })
      .catch(() => null);
    if (!g || g.code !== 0) warnings.push('git을 실행할 수 없습니다.');
    if (!this.o.ai) warnings.push('claude 실행기가 준비되지 않았습니다(CLAUDE.md 생성).');
    return {
      mode: 'import',
      steps: this.steps(p),
      toolWarnings: warnings,
      setupTicketId: this.setupTicketId(p),
      supplement: { result: this.step(p, 'supplement').result },
    };
  }

  // ---- 보완 계획 ----

  private stackOf(p: ProjectRow): ProjectStack {
    return p.stack as ProjectStack;
  }

  private defaultBranchOf(p: ProjectRow): string {
    const c = this.step(p, 'confirm').input as { defaultBranch?: string } | null;
    return c?.defaultBranch ?? 'main';
  }

  private async repoState(p: ProjectRow): Promise<{
    isRepo: boolean;
    hasCommit: boolean;
    currentBranch: string | null;
    hasOrigin: boolean;
  }> {
    const git = (args: string[]) => this.o.git.run(p.folderPath, args, { allowFailure: true });
    const top = await git(['rev-parse', '--show-toplevel']);
    const isRepo =
      top.code === 0 && realPathLoose(top.stdout.trim()) === realPathLoose(p.folderPath);
    if (!isRepo) return { isRepo: false, hasCommit: false, currentBranch: null, hasOrigin: false };
    const head = await git(['rev-parse', '--verify', '--quiet', 'HEAD']);
    const cur = await git(['symbolic-ref', '--quiet', '--short', 'HEAD']);
    const org = await git(['remote', 'get-url', 'origin']);
    return {
      isRepo,
      hasCommit: head.code === 0,
      currentBranch: cur.code === 0 && cur.stdout.trim() !== '' ? cur.stdout.trim() : null,
      hasOrigin: org.code === 0 && org.stdout.trim() !== '',
    };
  }

  /** 6.4절: 항목별 파일 변경 계획. 아무것도 쓰지 않는다. */
  private plan(
    p: ProjectRow,
    items: readonly SupplementItem[],
    input: Pick<SupplementInput, 'claudeMdContent'>,
  ): { files: SupplementFile[]; warnings: string[] } {
    const root = p.folderPath;
    const stack = this.stackOf(p);
    const files: SupplementFile[] = [];
    const warnings: string[] = [];
    const exists = (rel: string): boolean => {
      try {
        fs.lstatSync(path.join(root, rel));
        return true;
      } catch {
        return false;
      }
    };
    const wantsIgnore = items.includes('gitignore') || items.includes('git_init');
    if (wantsIgnore) {
      const wanted = gitignoreLinesFor(stack);
      if (!exists('.gitignore')) {
        files.push({ path: '.gitignore', action: 'create', content: `${wanted.join('\n')}\n` });
      } else {
        const cur = fs.readFileSync(path.join(root, '.gitignore'), 'utf8');
        const have = new Set(cur.split('\n').map((l) => l.trim()));
        const missing = wanted.filter((l) => !have.has(l));
        if (missing.length > 0) {
          files.push({ path: '.gitignore', action: 'append', content: `${missing.join('\n')}\n` });
        }
      }
    }
    if (items.includes('standard_files')) {
      for (const f of buildStandardFiles({ name: p.name, description: p.description, stack })) {
        if (f.path === '.gitignore') continue;
        if (f.path === 'CLAUDE.md' && items.includes('claude_md')) continue;
        if (!exists(f.path)) files.push({ path: f.path, action: 'create', content: f.content });
      }
    }
    if (items.includes('claude_md')) {
      if (exists('CLAUDE.md')) warnings.push('CLAUDE.md가 이미 있어 생성할 수 없습니다.');
      else if (input.claudeMdContent !== undefined) {
        files.push({ path: 'CLAUDE.md', action: 'create', content: input.claudeMdContent });
      }
    }
    return { files, warnings };
  }

  /** 미커밋 파일 가운데 이미 추적 중인데 비밀 패턴인 것(경고만) */
  private async trackedSecrets(p: ProjectRow): Promise<string[]> {
    const r = await this.o.git.run(p.folderPath, ['ls-files', '-z'], { allowFailure: true });
    if (r.code !== 0) return [];
    return r.stdout.split('\0').filter((x) => x !== '' && isSecretPath(x));
  }

  async preview(
    ref: string,
    q: { step: 'folder' | 'supplement'; items?: string | undefined },
  ): Promise<{ files: SupplementFile[]; commitFiles: string[]; warnings: string[] }> {
    const p = this.importProject(ref);
    if (q.step === 'folder') {
      return {
        files: [],
        commitFiles: [],
        warnings: ['폴더 단계는 새 프로젝트 마법사에서만 씁니다.'],
      };
    }
    const wanted = (q.items ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s !== '');
    const parsed = SupplementInputSchema.shape.items.safeParse(wanted);
    if (!parsed.success) {
      throw svcError('validation_failed', '알 수 없는 보완 항목입니다.', {
        details: [{ path: 'items', message: '항목 이름이 올바르지 않습니다' }],
      });
    }
    const draft = (this.step(p, 'supplement').result as SupplementResult | null)?.claudeMdDraft;
    const { files, warnings } = this.plan(p, parsed.data, {
      ...(typeof draft === 'string' ? { claudeMdContent: draft } : {}),
    });
    const state = await this.repoState(p);
    const commitFiles = files.map((f) => f.path);
    if (parsed.data.includes('git_init') && !state.hasCommit) {
      for (const f of await this.untracked(p)) if (!commitFiles.includes(f)) commitFiles.push(f);
    }
    const secrets = commitFiles.filter((f) => isSecretPath(f));
    if (secrets.length > 0) {
      warnings.push(
        `비밀 파일 패턴이 남아 있어 commit하지 않습니다: ${secrets.slice(0, 5).join(', ')}`,
      );
    }
    const tracked = await this.trackedSecrets(p);
    if (tracked.length > 0) {
      warnings.push(`이미 추적 중인 비밀 파일 패턴이 있습니다: ${tracked.slice(0, 5).join(', ')}`);
    }
    if (
      state.isRepo &&
      state.currentBranch !== null &&
      state.currentBranch !== this.defaultBranchOf(p)
    ) {
      warnings.push(
        `기본 브랜치(${this.defaultBranchOf(p)})가 아닌 ${state.currentBranch}가 checkout되어 있어 commit하지 않고 파일만 둡니다.`,
      );
    }
    return { files, commitFiles, warnings };
  }

  private async untracked(p: ProjectRow): Promise<string[]> {
    const r = await this.o.git.run(
      p.folderPath,
      ['ls-files', '--others', '--exclude-standard', '-z'],
      { allowFailure: true },
    );
    if (r.code !== 0) return [];
    return r.stdout
      .split('\0')
      .filter((x) => x !== '' && !(ALWAYS_EXCLUDED as readonly string[]).includes(x));
  }

  // ---- 4단계: 선택적 보완 ----

  private assertNotBusy(p: ProjectRow): void {
    const b = this.busy.get(p.id);
    if (b) throw svcError('step_running', `${b.key} 단계가 실행 중입니다.`);
  }

  private assertOrder(p: ProjectRow, key: WizardStepKey): void {
    const idx = IMPORT_STEPS.indexOf(key as (typeof IMPORT_STEPS)[number]);
    const rows = new Map(listWizardSteps(this.o.repo, p.id).map((r) => [r.stepKey, r]));
    for (const prev of IMPORT_STEPS.slice(0, idx)) {
      const st = rows.get(prev)?.state;
      if (st !== 'done' && st !== 'skipped') {
        throw svcError('step_order', `이전 단계(${prev})를 먼저 끝내거나 건너뛰어야 합니다.`, {
          current: { blockedBy: prev },
        });
      }
    }
  }

  private async assertWritable(p: ProjectRow): Promise<void> {
    const c = await checkProjectFolder(
      { git: this.o.git, lockProbe: this.o.lockProbe },
      p.folderPath,
    );
    if (c.scriptLocked) {
      throw svcError(
        'script_locked',
        '기존 스크립트가 폴더의 락을 잡고 있어 쓰기 작업을 막습니다.',
      );
    }
  }

  async run(
    ref: string,
    key: WizardStepKey,
    rawInput: unknown,
    actor: Actor,
  ): Promise<{ status: 200; step: WizardStepDto }> {
    const p = this.importProject(ref);
    if (key !== 'supplement') throw svcError('not_found', '실행할 수 없는 단계입니다.');
    this.assertNotBusy(p);
    this.assertOrder(p, key);
    const parsed = SupplementInputSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw svcError('validation_failed', '입력값이 올바르지 않습니다.', {
        details: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      });
    }
    const input = parsed.data;
    const cur = this.step(p, 'supplement');
    const prev = (cur.result as SupplementResult | null) ?? null;
    const items = ITEM_ORDER.filter((i) => input.items.includes(i));
    if (
      items.includes('claude_md') &&
      input.claudeMdContent === undefined &&
      !prev?.claudeMdDraft
    ) {
      throw svcError('validation_failed', 'CLAUDE.md 내용이 필요합니다(초안을 만든 뒤 보내세요).', {
        details: [{ path: 'claudeMdContent', message: '필수' }],
      });
    }
    if (items.includes('github_repo') && !input.github) {
      throw svcError('validation_failed', 'GitHub 저장소 정보가 필요합니다.', {
        details: [{ path: 'github', message: '필수' }],
      });
    }
    await this.assertWritable(p);
    const state0 = await this.repoState(p);
    if (!state0.isRepo && items.some((i) => i !== 'git_init') && !items.includes('git_init')) {
      throw svcError('validation_failed', 'Git 저장소가 없어 git_init을 함께 골라야 합니다.', {
        details: [{ path: 'items', message: 'git_init 필요' }],
      });
    }

    const abort = new AbortController();
    let finish!: () => void;
    const done = new Promise<void>((r) => (finish = r));
    this.busy.set(p.id, { key, abort, done });
    updateWizardStep(this.o.repo, p.id, key, { state: 'running', input, error: null });
    const result: SupplementResult = {
      items: { ...(prev?.items ?? {}) },
      warnings: [],
      committed: prev?.committed ?? null,
      claudeMdDraft: prev?.claudeMdDraft ?? null,
      draftRunId: prev?.draftRunId ?? null,
    };
    let failure: string | null = null;
    try {
      failure = await this.supplement(p, items, input, result, actor);
    } catch (e) {
      failure = (e as Error).message;
    } finally {
      this.busy.delete(p.id);
      finish();
    }
    const state = failure === null ? 'done' : 'failed';
    updateWizardStep(this.o.repo, p.id, key, { state, result, error: failure });
    this.o.bus.publish({ type: 'wizard.step', projectId: p.id, data: { stepKey: key, state } });
    if (failure !== null) {
      throw svcError('step_failed', failure, { current: this.step(p, key) });
    }
    return { status: 200, step: this.step(p, key) };
  }

  private artifact(
    p: ProjectRow,
    kind: WizardArtifactRow['kind'],
    ref: string,
    contentSha?: string | null,
  ): WizardArtifactRow {
    return addWizardArtifact(this.o.repo, {
      projectId: p.id,
      kind,
      ref,
      ...(contentSha !== undefined ? { contentSha } : {}),
    });
  }

  /** 선택한 항목을 순서대로 실행한다. 이미 성공한 항목은 건너뛰고, 실패하면 사유 문자열을 돌려준다. */
  private async supplement(
    p: ProjectRow,
    items: readonly SupplementItem[],
    input: SupplementInput,
    result: SupplementResult,
    actor: Actor,
  ): Promise<string | null> {
    const root = p.folderPath;
    const git = (args: string[], allowFailure = false) =>
      this.o.git.run(root, args, { allowFailure });
    const added: string[] = [];
    const failures: string[] = [];
    const itemDone = (i: SupplementItem): boolean => result.items[i]?.state === 'done';
    const fail = (i: SupplementItem, msg: string): void => {
      result.items[i] = { state: 'failed', message: msg };
      failures.push(`${i}: ${msg}`);
    };
    const ok = (i: SupplementItem): void => void (result.items[i] = { state: 'done' });

    // git init + 필요하면 첫 commit 준비
    let state = await this.repoState(p);
    const needInit = items.includes('git_init') && !itemDone('git_init');
    if (needInit) {
      try {
        if (!state.isRepo) {
          await git(['init', '-b', this.defaultBranchOf(p)]);
          this.artifact(p, 'git_init', '.git');
        }
        ok('git_init');
      } catch (e) {
        fail('git_init', (e as Error).message.slice(0, 200));
      }
      state = await this.repoState(p);
    }
    const gitignoreWanted = items.includes('gitignore') || items.includes('git_init');

    // 파일 항목: .gitignore → 표준 파일 → CLAUDE.md
    const writeable = new Set<SupplementItem>();
    if (gitignoreWanted && !itemDone('gitignore')) writeable.add('gitignore');
    if (items.includes('standard_files') && !itemDone('standard_files'))
      writeable.add('standard_files');
    if (items.includes('claude_md') && !itemDone('claude_md')) writeable.add('claude_md');
    if (writeable.size > 0) {
      const draft = result.claudeMdDraft ?? undefined;
      const content = input.claudeMdContent ?? draft;
      const { files, warnings } = this.plan(
        p,
        [...writeable, ...(writeable.has('gitignore') ? (['gitignore'] as const) : [])],
        content !== undefined ? { claudeMdContent: content } : {},
      );
      for (const w of warnings) result.warnings.push(w);
      if (writeable.has('claude_md') && warnings.some((w) => w.includes('이미 있어'))) {
        fail('claude_md', 'CLAUDE.md가 이미 있습니다.');
        writeable.delete('claude_md');
      }
      for (const f of files) {
        const abs = path.join(root, f.path);
        const rootReal = realPathLoose(root);
        if (!isInside(rootReal, realPathLoose(path.dirname(abs)))) {
          failures.push(`${f.path}: 폴더 밖 경로`);
          continue;
        }
        try {
          if (f.action === 'create') {
            const dir = path.dirname(abs);
            if (!fs.existsSync(dir)) {
              fs.mkdirSync(dir, { recursive: true });
              this.artifact(p, 'dir', path.relative(root, dir));
            }
            fs.writeFileSync(abs, f.content, { flag: 'wx', mode: 0o644 });
            this.artifact(p, 'file', f.path, sha(f.content));
          } else {
            const cur = fs.readFileSync(abs, 'utf8');
            const sep = cur === '' || cur.endsWith('\n') ? '' : '\n';
            const next = `${cur}${sep}${f.content}`;
            fs.writeFileSync(abs, next);
            this.artifact(
              p,
              'appended_lines',
              `${f.path}::${JSON.stringify({ add: `${sep}${f.content}` })}`,
              sha(next),
            );
          }
          added.push(f.path);
        } catch (e) {
          const code = (e as NodeJS.ErrnoException).code;
          const msg =
            code === 'EEXIST' ? '이미 있는 파일입니다.' : `쓰지 못했습니다(${code ?? '오류'}).`;
          const owner: SupplementItem =
            f.path === '.gitignore'
              ? 'gitignore'
              : f.path === 'CLAUDE.md'
                ? 'claude_md'
                : 'standard_files';
          fail(owner, `${f.path}: ${msg}`);
        }
      }
      for (const i of writeable) if (result.items[i]?.state !== 'failed') ok(i);
    }

    // commit (ND-5)
    state = await this.repoState(p);
    const wantCommit = needInit || (added.length > 0 && state.isRepo);
    if (wantCommit && state.isRepo && failures.length === 0) {
      const err = await this.commit(p, state, added, result);
      if (err) {
        failures.push(`commit: ${err}`);
        if (needInit) result.items['git_init'] = { state: 'failed', message: err };
      }
    }

    // GitHub 저장소 생성
    if (items.includes('github_repo') && !itemDone('github_repo') && failures.length === 0) {
      try {
        await this.githubRepo(p, input.github as NonNullable<SupplementInput['github']>);
        ok('github_repo');
      } catch (e) {
        fail('github_repo', (e as Error).message);
      }
    }

    appendAudit(this.o.repo, {
      actorType: 'admin',
      actorId: actor.userId,
      action: 'project.import_supplement',
      targetType: 'project',
      targetId: p.id,
      projectId: p.id,
      before: null,
      after: { items, failures },
      result: failures.length === 0 ? 'success' : 'failure',
      ip: actor.ip,
    });
    return failures.length === 0 ? null : failures.join('; ');
  }

  /** 서버가 추가·수정한 경로만 commit한다(기존 미커밋 변경은 건드리지 않음). 실패 사유 또는 null */
  private async commit(
    p: ProjectRow,
    state: { hasCommit: boolean; currentBranch: string | null },
    added: string[],
    result: SupplementResult,
  ): Promise<string | null> {
    const root = p.folderPath;
    const git = (args: string[], allowFailure = false) =>
      this.o.git.run(root, args, { allowFailure });
    const target = this.defaultBranchOf(p);
    if (state.hasCommit && state.currentBranch !== target) {
      result.warnings.push(
        `기본 브랜치(${target})가 아닌 ${state.currentBranch ?? '(분리된 HEAD)'}가 checkout되어 있어 commit하지 않고 파일만 두었습니다.`,
      );
      return null;
    }
    let paths = [...added];
    if (!state.hasCommit) {
      // 첫 commit: .gitignore를 반영한 전체 파일(계획 파일 제외)
      paths = [...new Set([...paths, ...(await this.untracked(p))])];
    }
    const secrets = paths.filter((f) => isSecretPath(f));
    if (secrets.length > 0) {
      return `비밀 파일 패턴이 남아 있어 commit하지 않았습니다: ${secrets.slice(0, 5).join(', ')}`;
    }
    if (paths.length === 0) return null;
    const name = await git(['config', 'user.name'], true);
    const mail = await git(['config', 'user.email'], true);
    if (name.stdout.trim() === '' || mail.stdout.trim() === '') {
      return 'Git 작성자(user.name, user.email)가 설정되어 있지 않습니다.';
    }
    for (let i = 0; i < paths.length; i += 200) {
      await git(['add', '--', ...paths.slice(i, i + 200)]);
    }
    const staged = await git(['diff', '--cached', '--quiet', '--', ...paths.slice(0, 200)], true);
    if (staged.code === 0 && state.hasCommit) return null;
    const args = state.hasCommit
      ? ['commit', '-m', IMPORT_COMMIT_MESSAGE, '--only', '--', ...paths]
      : ['commit', '-m', IMPORT_COMMIT_MESSAGE];
    await git(args);
    const head = (await git(['rev-parse', 'HEAD'])).stdout.trim();
    this.artifact(p, 'commit', head);
    result.committed = head;
    return null;
  }

  private async githubRepo(
    p: ProjectRow,
    input: { owner: string; name: string; visibility: 'private' | 'public' },
  ): Promise<void> {
    const state = await this.repoState(p);
    if (state.hasOrigin) throw new StepFailure('이미 origin이 있어 저장소를 만들 수 없습니다.');
    if (!state.hasCommit) throw new StepFailure('commit이 없어 push할 수 없습니다.');
    const full = `${input.owner}/${input.name}`;
    const view = await this.o.gh.run(p.folderPath, ['repo', 'view', full, '--json', 'name'], {
      allowFailure: true,
    });
    if (view.code === 0) {
      throw svcError('repo_exists', `이미 있는 저장소입니다: ${full}. 다른 이름을 입력하세요.`);
    }
    const created = await createGithubRepo(this.o.gh, {
      name: full,
      visibility: input.visibility,
      sourceDir: p.folderPath,
    });
    if (!created.ok) throw new StepFailure(`저장소를 만들지 못했습니다: ${created.message}`);
    this.artifact(p, 'github_repo', full);
    const url = (
      await this.o.git.run(p.folderPath, ['remote', 'get-url', 'origin'], { allowFailure: true })
    ).stdout.trim();
    const ref = parseRemoteUrl(url);
    setProjectRemote(this.o.repo, p.id, {
      originUrl: url,
      githubOwner: ref?.owner ?? input.owner,
      githubRepo: ref?.repo ?? input.name,
    });
    const branch = state.currentBranch ?? this.defaultBranchOf(p);
    const push = await this.o.git.run(p.folderPath, ['push', '-u', 'origin', branch], {
      allowFailure: true,
    });
    if (push.code !== 0) {
      throw new StepFailure(
        `저장소는 만들었지만 push에 실패했습니다: ${push.stderr.trim().slice(0, 300)}`,
      );
    }
  }

  // ---- CLAUDE.md 초안(AI, 읽기 도구만) ----

  /** `POST …/wizard/claude-md/draft`: 202. 완료 후 `supplement.result.claudeMdDraft`로 받는다. */
  async draftClaudeMd(ref: string): Promise<{ status: 202; step: WizardStepDto }> {
    const p = this.importProject(ref);
    this.assertNotBusy(p);
    this.assertOrder(p, 'supplement');
    if (fs.existsSync(path.join(p.folderPath, 'CLAUDE.md'))) {
      throw svcError('claude_md_exists', 'CLAUDE.md가 이미 있습니다.');
    }
    if (!this.o.ai) throw svcError('unavailable', 'claude 실행기가 준비되지 않았습니다.');
    await this.assertWritable(p);
    const ticketId = this.setupTicketId(p);
    if (!ticketId) throw svcError('not_found', '설정 티켓을 찾을 수 없습니다.');
    const ticketKey = (
      this.o.repo.db.select().from(tickets).where(eq(tickets.id, ticketId)).get() as { key: string }
    ).key;
    const prev = (this.step(p, 'supplement').result as SupplementResult | null) ?? {
      items: {},
      warnings: [],
      committed: null,
    };
    updateWizardStep(this.o.repo, p.id, 'supplement', { state: 'running', error: null });
    const abort = new AbortController();
    const done = this.runDraft(p, ticketId, ticketKey, prev, abort.signal)
      .catch((e: unknown) => {
        updateWizardStep(this.o.repo, p.id, 'supplement', {
          state: 'failed',
          error: `예기치 않은 오류: ${(e as Error).message}`,
        });
      })
      .finally(() => {
        this.busy.delete(p.id);
        try {
          this.o.bus.publish({
            type: 'wizard.step',
            projectId: p.id,
            data: { stepKey: 'supplement' },
          });
        } catch {
          /* 서버 종료 중 */
        }
      });
    this.busy.set(p.id, { key: 'claude_md_draft', abort, done });
    return { status: 202, step: this.step(p, 'supplement') };
  }

  private async runDraft(
    p: ProjectRow,
    ticketId: string,
    ticketKey: string,
    prev: SupplementResult,
    signal: AbortSignal,
  ): Promise<void> {
    const ai = this.o.ai as AiAdapter;
    const repo = this.o.repo;
    const eff = loadEffectiveSettings(repo, this.o.ctx, { projectId: p.id });
    const job = enqueueJob(repo, {
      projectId: p.id,
      ticketId,
      kind: 'import_claude_md',
      resource: 'ai',
      persona: 'tech_writer',
    });
    markJobRunning(repo, job.id);
    const sessionId = randomUUID();
    createAiSession(repo, {
      id: sessionId,
      projectId: p.id,
      ticketId,
      cwd: p.folderPath,
      persona: 'tech_writer',
    });
    const ports = portRangeOfSlot(0);
    const prompt = assembleFirstPrompt({
      kind: 'import_claude_md',
      projectName: p.name,
      ticketKey,
      cwd: p.folderPath,
      writeScope: '(파일을 쓰지 않는다)',
      portBase: ports.portBase,
      portEnd: ports.portEnd,
      persona: 'tech_writer',
      onConflict: 'auto',
      inputMaterials: [
        '작업 유형: import_claude_md',
        `기술 스택: ${p.stack}`,
        '읽기 도구(Read, Glob, Grep)로 이 폴더를 분석한 뒤, 새 CLAUDE.md의 전체 내용을 마크다운으로 최종 응답에 출력한다. 파일은 직접 쓰지 않는다(서버가 저장한다). 개요·기술 스택·빌드·테스트 명령·컨벤션·폴더 구조 절을 포함한다.',
      ].join('\n\n'),
    });
    const logDir = path.join(this.o.dataRoot, 'logs', 'runs', repo.ids.next());
    const run = startRun(repo, {
      jobId: job.id,
      projectId: p.id,
      ticketId,
      sessionId,
      persona: 'tech_writer',
      config: { tools: 'read-only' },
      input: { kind: 'import_claude_md' },
      logDir,
      model: null,
    });
    const before = await this.o.git.run(p.folderPath, ['status', '--porcelain'], {
      allowFailure: true,
    });
    const res = await ai.run({
      runId: run.id,
      logDir,
      cwd: p.folderPath,
      prompt,
      sessionId,
      resume: false,
      // 읽기 도구만 허용(03 6.4절): `allowed` 전략은 나열한 도구 외에는 묻지 않고 거부한다.
      permissionStrategy: 'allowed',
      maxTurns: Number(eff.values['maxTurns.step'] ?? 25),
      model: (eff.values['model'] as string | null) ?? null,
      allowedTools: ['Read', 'Glob', 'Grep'],
      signal,
    });
    const s = res.summary;
    const limit = detectLimit({
      endedInError: res.exitCode !== 0 || s.isError,
      errorResultText: s.isError ? s.resultText : null,
      stderr: res.stderrTail,
      structuredHint: s.limitHint,
    });
    const after = await this.o.git.run(p.folderPath, ['status', '--porcelain'], {
      allowFailure: true,
    });
    const fail = (msg: string, status: 'failed' | 'canceled' = 'failed'): void => {
      finishRun(repo, run.id, { status: 'failed', exitCode: res.exitCode, failureSummary: msg });
      finishJob(repo, job.id, status);
      updateWizardStep(repo, p.id, 'supplement', { state: 'failed', error: msg });
    };
    if (res.outcome === 'aborted') {
      finishRun(repo, run.id, {
        status: 'interrupted',
        interruptReason: 'cancel',
        exitCode: res.exitCode,
      });
      finishJob(repo, job.id, 'canceled');
      updateWizardStep(repo, p.id, 'supplement', { state: 'failed', error: '취소되었습니다.' });
      return;
    }
    if (limit.reached)
      return fail(
        `사용량 한도에 도달했습니다. 한도가 풀린 뒤 다시 실행하세요. (${limit.sourceText ?? ''})`,
      );
    if (res.outcome !== 'exited' || res.exitCode !== 0 || s.isError) {
      return fail(`claude 실행에 실패했습니다(종료 코드 ${res.exitCode}).`);
    }
    if (before.stdout !== after.stdout)
      return fail('분석 중 폴더 파일이 바뀌었습니다. 초안을 버렸습니다.');
    const text = stripJsonTail(s.resultText ?? '').trim();
    if (text === '') return fail('claude가 CLAUDE.md 내용을 돌려주지 않았습니다.');
    finishRun(repo, run.id, {
      status: 'succeeded',
      exitCode: res.exitCode,
      turns: s.turns,
      costUsd: s.costUsd,
    });
    finishJob(repo, job.id, 'succeeded');
    const next: SupplementResult = { ...prev, claudeMdDraft: `${text}\n`, draftRunId: run.id };
    updateWizardStep(repo, p.id, 'supplement', { state: 'pending', error: null, result: next });
  }

  // ---- 건너뛰기·완료 ----

  skip(ref: string, key: WizardStepKey): WizardStepDto {
    const p = this.importProject(ref);
    if (key !== 'supplement') throw svcError('step_not_skippable', '건너뛸 수 없는 단계입니다.');
    this.assertNotBusy(p);
    this.assertOrder(p, key);
    if (this.step(p, key).state === 'done') {
      throw svcError('step_not_skippable', '이미 완료한 단계입니다.');
    }
    updateWizardStep(this.o.repo, p.id, key, { state: 'skipped', error: null });
    return this.step(p, key);
  }

  async finish(ref: string, actor: Actor): Promise<ProjectRow> {
    const p = this.importProject(ref);
    this.assertNotBusy(p);
    this.assertOrder(p, 'finish');
    // Git 저장소 필수(6.4절 `git_init`): 저장소와 commit이 없으면 등록할 수 없다.
    const state = await this.repoState(p);
    if (!state.isRepo || !state.hasCommit) {
      throw svcError(
        'step_order',
        'Git 저장소와 첫 commit이 필요합니다. 보완 단계에서 git_init을 실행하세요.',
        { current: { blockedBy: 'supplement' } },
      );
    }
    const branch = this.defaultBranchOf(p);
    const exists = await this.o.git.run(
      p.folderPath,
      ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`],
      { allowFailure: true },
    );
    if (exists.code !== 0) {
      throw svcError('branch_not_found', `기본 브랜치 ${branch}이(가) 저장소에 없습니다.`, {
        details: [{ path: 'defaultBranch', message: '존재하지 않는 브랜치' }],
      });
    }
    await this.o.settings.patch(
      { layer: 'project', projectId: p.id },
      { set: { 'git.defaultBranch': branch }, unset: [] },
      { userId: actor.userId, ip: actor.ip },
      { project: getProject(this.o.repo, p.id) as ProjectRow },
    );
    return this.o.onboarding.completeSetup(p, actor, 'project.import_finish');
  }

  // ---- 취소 (ND-6) ----

  cancelPreview(ref: string): {
    artifacts: { kind: string; ref: string; willRevert: boolean; reason: string }[];
  } {
    const p = this.importProject(ref);
    return {
      artifacts: listLiveWizardArtifacts(this.o.repo, p.id).map((a) => {
        if (a.kind === 'github_repo') {
          return {
            kind: a.kind,
            ref: a.ref,
            willRevert: false,
            reason: '자동 삭제하지 않습니다("저장소도 삭제"를 고르면 삭제).',
          };
        }
        if (a.kind === 'commit') {
          return {
            kind: a.kind,
            ref: a.ref,
            willRevert: false,
            reason: 'commit은 되돌리지 않습니다(기록 보존).',
          };
        }
        return {
          kind: a.kind,
          ref: a.ref,
          willRevert: true,
          reason: '이 import가 추가했습니다(내용이 그대로일 때만 제거).',
        };
      }),
    };
  }

  private async revertOne(p: ProjectRow, a: WizardArtifactRow): Promise<boolean> {
    const root = path.resolve(p.folderPath);
    const inside = (abs: string): boolean => abs.startsWith(root + path.sep);
    switch (a.kind) {
      case 'file': {
        const abs = path.resolve(root, a.ref);
        if (!inside(abs)) return false;
        try {
          const st = fs.lstatSync(abs);
          if (!st.isFile() || sha(fs.readFileSync(abs)) !== a.contentSha) return false;
          fs.rmSync(abs);
          return true;
        } catch {
          return false;
        }
      }
      case 'appended_lines': {
        const sep = a.ref.indexOf('::');
        const rel = a.ref.slice(0, sep);
        const add = (JSON.parse(a.ref.slice(sep + 2)) as { add: string }).add;
        const abs = path.resolve(root, rel);
        if (!inside(abs)) return false;
        try {
          const cur = fs.readFileSync(abs, 'utf8');
          if (sha(cur) !== a.contentSha || !cur.endsWith(add)) return false;
          fs.writeFileSync(abs, cur.slice(0, cur.length - add.length));
          return true;
        } catch {
          return false;
        }
      }
      case 'dir': {
        const abs = path.resolve(root, a.ref);
        if (!inside(abs)) return false;
        try {
          fs.rmdirSync(abs);
          return true;
        } catch {
          return false;
        }
      }
      case 'git_init': {
        // 서버의 commit 외에 다른 commit이 없을 때만 `.git`을 제거한다.
        const others = await this.o.git.run(p.folderPath, ['log', '--format=%H %s'], {
          allowFailure: true,
        });
        const lines = others.code === 0 ? others.stdout.split('\n').filter((l) => l !== '') : [];
        if (lines.some((l) => !l.endsWith(IMPORT_COMMIT_MESSAGE))) return false;
        fs.rmSync(path.join(root, '.git'), { recursive: true, force: true });
        return true;
      }
      default:
        return false;
    }
  }

  async cancel(
    ref: string,
    body: { deleteRepo: boolean },
    actor: Actor,
    opts: { assertReauth?: () => void } = {},
  ): Promise<{
    results: {
      target: 'registration' | 'folder' | 'repo';
      ok: boolean;
      message: string;
      manualUrl: string | null;
    }[];
  }> {
    const p0 = this.o.projects.resolve(ref);
    if (p0.isSystem === 1) throw svcError('system_project', '기본 프로젝트는 취소할 수 없습니다.');
    const p = this.importProject(ref);
    if (body.deleteRepo) opts.assertReauth?.();
    const b = this.busy.get(p.id);
    if (b) {
      b.abort.abort();
      await b.done;
    }
    const arts = listLiveWizardArtifacts(this.o.repo, p.id);
    const results: {
      target: 'registration' | 'folder' | 'repo';
      ok: boolean;
      message: string;
      manualUrl: string | null;
    }[] = [];
    // 만든 순서의 역순으로 되돌린다. 변경됐거나 다른 commit이 있으면 그대로 둔다.
    const kept: string[] = [];
    let reverted = 0;
    for (const a of [...arts].reverse()) {
      if (a.kind === 'github_repo' || a.kind === 'commit') continue;
      let did = false;
      try {
        did = await this.revertOne(p, a);
      } catch {
        did = false;
      }
      if (did) {
        reverted++;
        markWizardArtifactReverted(this.o.repo, a.id);
      } else kept.push(a.ref.split('::')[0] ?? a.ref);
    }
    results.push({
      target: 'folder',
      ok: kept.length === 0,
      message:
        kept.length === 0
          ? `서버가 추가한 항목 ${reverted}개를 되돌렸습니다. 폴더는 옮기거나 지우지 않았습니다.`
          : `서버가 추가한 항목 중 ${kept.length}개는 내용이 바뀌었거나 다른 commit이 있어 그대로 두었습니다: ${kept.slice(0, 5).join(', ')}`,
      manualUrl: null,
    });
    this.o.onboarding.abandonSetup(p, actor, 'project.import_cancel', {
      deleteRepo: body.deleteRepo,
    });
    results.unshift({
      target: 'registration',
      ok: true,
      message: '프로젝트 등록을 취소했습니다.',
      manualUrl: null,
    });
    const repoArt = arts.find((a) => a.kind === 'github_repo');
    if (repoArt && body.deleteRepo) {
      const r = await this.o.gh
        .run(this.o.dataRoot, ['repo', 'delete', repoArt.ref, '--yes'], { allowFailure: true })
        .catch(() => null);
      results.push(
        r && r.code === 0
          ? {
              target: 'repo',
              ok: true,
              message: `GitHub 저장소 ${repoArt.ref}을(를) 삭제했습니다.`,
              manualUrl: null,
            }
          : {
              target: 'repo',
              ok: false,
              message: '저장소 삭제 실패. GitHub 웹에서 직접 삭제하세요.',
              manualUrl: `https://github.com/${repoArt.ref}/settings`,
            },
      );
      if (r && r.code === 0) markWizardArtifactReverted(this.o.repo, repoArt.id);
    }
    this.o.bus.publish({ type: 'project.deleted', projectId: p.id });
    return { results };
  }
}

/** 응답 끝에 붙은 ```json 블록(출력 계약)을 떼어 CLAUDE.md 본문만 남긴다 */
function stripJsonTail(text: string): string {
  const i = text.lastIndexOf('```json');
  if (i < 0) return text;
  const tail = text.slice(i);
  return /^```json[\s\S]*```\s*$/.test(tail) ? text.slice(0, i) : text;
}
