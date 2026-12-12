import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { ProjectStack, WizardStepKey, WizardStepState } from '@devserver/shared';
import {
  ClaudeInitInputSchema,
  GithubRepoInputSchema,
  SettingsStepInputSchema,
  type OnboardingBasicRequest,
} from '@devserver/shared';
import type { AiAdapter } from '../adapters/ai/claude-adapter.js';
import type { GhCli, GitCli } from '../adapters/git/index.js';
import type { LockProbe } from '../adapters/process/flock.js';
import { portRangeOfSlot } from '../queue/test-ports.js';
import { loadEffectiveSettings, type DefaultsContext } from '../config/index.js';
import type { Db } from '../db/client.js';
import {
  addTrashEntry,
  addWizardArtifact,
  appendAudit,
  appendTicketEvent,
  createAiSession,
  createProject,
  createTicket,
  enqueueJob,
  ensureWizardSteps,
  findProjectByFolder,
  findProjectBySlug,
  findProjectByPrefix,
  finishJob,
  finishRun,
  getProject,
  getTicket,
  getWizardStep,
  listLiveWizardArtifacts,
  listWizardSteps,
  markJobRunning,
  markWizardArtifactReverted,
  releaseSlug,
  saveProjectCheck,
  setProjectRemote,
  startRun,
  updateProjectStatus,
  updateWizardStep,
  type ProjectRow,
  type RepoDeps,
  type WizardArtifactRow,
  type WizardStepRow,
} from '../db/repos/index.js';
import { checkProjectFolder } from '../engine/project-check.js';
import { checkKindSpecific } from '../engine/judge.js';
import { detectLimit } from '../engine/limit-detect.js';
import { readAiOutput } from '../engine/output-contract.js';
import { parseRemoteUrl, createGithubRepo } from '../adapters/git/gh-cli.js';
import type { EventBus } from '../events/bus.js';
import { assembleFirstPrompt, assembleResumePrompt } from '../prompts/assemble.js';
import {
  CLAUDE_INIT_COMMIT_MESSAGE,
  INITIAL_COMMIT_MESSAGE,
  STANDARD_DIRS,
  buildStandardFiles,
  type TemplateFile,
} from '../templates/standard-project/index.js';
import { svcError } from './errors.js';
import { Outbox, type TicketCore } from './ticket-core.js';
import type { Actor, ProjectService } from './project-service.js';
import type { SettingsService } from './settings-service.js';

// 03 4절·12 4.2절·05 8.2절: 온보딩 마법사. 단계 상태·산출물은 DB에 남기고(AP-2), 되돌리기는 이 온보딩이
// 직접 만든 것(wizard_artifacts)에만 적용한다. `claude_init` run은 설정 티켓의 run으로 프로젝트 폴더에서 직접 실행한다.

export const ONBOARDING_STEPS = [
  'basic',
  'folder',
  'claude_init',
  'github',
  'settings',
  'finish',
] as const satisfies readonly WizardStepKey[];
const SKIPPABLE: readonly WizardStepKey[] = ['claude_init', 'github', 'settings'];

export interface WizardStepDto {
  stepKey: WizardStepKey;
  state: WizardStepState;
  input: unknown;
  result: unknown;
  error: string | null;
  updatedAt: number;
}

export interface CancelResult {
  target: 'registration' | 'folder' | 'repo';
  ok: boolean;
  message: string;
  manualUrl: string | null;
}

export interface OnboardingOptions {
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
  /** 없으면 `claude_init`은 `503 unavailable` */
  ai?: AiAdapter | undefined;
}

const sha = (s: string | Buffer): string => createHash('sha256').update(s).digest('hex');
const utcStamp = (ms: number): string =>
  new Date(ms).toISOString().replace(/[-:]/g, '').slice(0, 15) + 'Z';
const json = (s: string | null): unknown => (s === null ? null : JSON.parse(s));

class StepFailure extends Error {}

export class OnboardingService {
  private readonly busy = new Map<
    string,
    { key: WizardStepKey; abort: AbortController; done: Promise<void> }
  >();

  constructor(private readonly o: OnboardingOptions) {}

  /** 진행 중인 백그라운드 작업(`claude_init`)이 끝날 때까지 기다린다(시험·종료용) */
  async idle(): Promise<void> {
    await Promise.all([...this.busy.values()].map((b) => b.done));
  }

  // ---- 조회 ----

  private wizardProject(ref: string): ProjectRow {
    const p = this.o.projects.resolve(ref);
    if (p.status !== 'setup' || p.createdVia !== 'onboarding') {
      throw svcError('invalid_project_status', '설정 중인 새 프로젝트만 마법사를 쓸 수 있습니다.');
    }
    return p;
  }

  private dto(r: WizardStepRow): WizardStepDto {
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
    return ONBOARDING_STEPS.flatMap((k) => {
      const r = rows.get(k);
      return r ? [this.dto(r)] : [];
    });
  }

  private step(p: ProjectRow, key: WizardStepKey): WizardStepDto {
    const r = getWizardStep(this.o.repo, p.id, key);
    if (!r) throw svcError('not_found', '마법사 단계를 찾을 수 없습니다.');
    return this.dto(r);
  }

  async get(ref: string): Promise<{
    mode: 'onboarding';
    steps: WizardStepDto[];
    toolWarnings: string[];
    setupTicketId: string | null;
  }> {
    const p = this.wizardProject(ref);
    return {
      mode: 'onboarding',
      steps: this.steps(p),
      toolWarnings: await this.toolWarnings(),
      setupTicketId: this.findSetupTicketId(p),
    };
  }

  private findSetupTicketId(p: ProjectRow): string | null {
    return findSetupTicket(this.o.repo, p.id)?.id ?? null;
  }

  /** 03 4.1절: `git`, `gh auth status`, `claude --version` 점검에서 실패한 도구 경고 */
  private async toolWarnings(): Promise<string[]> {
    const w: string[] = [];
    const cwd = this.o.dataRoot;
    const git = await this.o.git.run(cwd, ['--version'], { allowFailure: true }).catch(() => null);
    if (!git || git.code !== 0)
      w.push('git을 실행할 수 없습니다. 2단계(표준 폴더 생성)가 실패합니다.');
    const gh = await this.o.gh
      .run(cwd, ['auth', 'status'], { allowFailure: true })
      .catch(() => null);
    if (!gh || gh.code !== 0)
      w.push('GitHub 인증이 필요합니다. 호스트에서 `gh auth login`을 실행하세요(4단계).');
    if (!this.o.ai) w.push('claude 실행기가 준비되지 않았습니다(3단계).');
    return w;
  }

  // ---- 1단계: 시작 ----

  async start(
    body: OnboardingBasicRequest,
    actor: Actor,
  ): Promise<{
    project: ProjectRow;
    setupTicket: { id: string; key: string };
    steps: WizardStepDto[];
  }> {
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
    const eff = loadEffectiveSettings(this.o.repo, this.o.ctx);
    const folder = path.join(eff.values['projectsRoot'] as string, body.slug);
    if (findProjectByFolder(this.o.repo, folder)) {
      throw svcError('slug_taken', '같은 폴더를 쓰는 프로젝트가 있습니다.');
    }
    if (fs.existsSync(folder)) {
      let empty = false;
      try {
        empty = fs.statSync(folder).isDirectory() && fs.readdirSync(folder).length === 0;
      } catch {
        empty = false;
      }
      if (!empty) {
        throw svcError('folder_not_empty', `폴더가 비어 있지 않습니다: ${folder}`, {
          details: [{ path: 'slug', message: '이미 내용이 있는 폴더' }],
        });
      }
    }
    const out = this.o.core.tx((r) => {
      const project = createProject(r, {
        slug: body.slug,
        ticketPrefix: body.ticketPrefix,
        name: body.name,
        description: body.description,
        stack: body.stack,
        folderPath: folder,
        status: 'setup',
        createdVia: 'onboarding',
      });
      const t = createTicket(r, {
        projectId: project.id,
        type: 'setup',
        title: `${body.name} 프로젝트 설정`,
        description: '온보딩 마법사 진행 티켓입니다. 마법사를 완료하거나 취소하면 종료됩니다.',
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
      ensureWizardSteps(r, project.id, ONBOARDING_STEPS, {
        basic: { state: 'done', input: body, result: { folderPath: folder } },
      });
      appendAudit(r, {
        actorType: 'admin',
        actorId: actor.userId,
        action: 'project.onboarding_start',
        targetType: 'project',
        targetId: project.id,
        projectId: project.id,
        before: null,
        after: { slug: body.slug, stack: body.stack },
        result: 'success',
        ip: actor.ip,
      });
      return { project, setupTicket: { id: t.id, key: t.key } };
    });
    this.o.bus.publish({ type: 'project.updated', projectId: out.project.id });
    return { ...out, steps: this.steps(out.project) };
  }

  // ---- 미리보기 ----

  preview(
    ref: string,
    q: { step: 'folder' | 'supplement'; items?: string | undefined },
  ): {
    files: { path: string; action: 'create' | 'append'; content: string }[];
    commitFiles: string[];
    warnings: string[];
  } {
    const p = this.wizardProject(ref);
    if (q.step === 'supplement') {
      return {
        files: [],
        commitFiles: [],
        warnings: ['보완 단계는 가져오기(import) 마법사에서만 씁니다.'],
      };
    }
    const files = this.templateFiles(p);
    const warnings: string[] = [];
    if (fs.existsSync(p.folderPath) && fs.readdirSync(p.folderPath).length > 0) {
      const live = new Set(listLiveWizardArtifacts(this.o.repo, p.id).map((a) => a.ref));
      if (
        fs
          .readdirSync(p.folderPath)
          .some((n) => !live.has(n) && !STANDARD_DIRS.includes(n as never) && n !== '.git')
      ) {
        warnings.push('폴더에 서버가 만들지 않은 파일이 있어 2단계가 실패합니다.');
      }
    }
    return {
      files: files.map((f) => ({ path: f.path, action: 'create' as const, content: f.content })),
      commitFiles: files.map((f) => f.path),
      warnings,
    };
  }

  private templateFiles(p: ProjectRow): TemplateFile[] {
    return buildStandardFiles({
      name: p.name,
      description: p.description,
      stack: p.stack as ProjectStack,
    });
  }

  // ---- 단계 실행 ----

  private assertOrder(p: ProjectRow, key: WizardStepKey): void {
    const idx = ONBOARDING_STEPS.indexOf(key as (typeof ONBOARDING_STEPS)[number]);
    const rows = new Map(listWizardSteps(this.o.repo, p.id).map((r) => [r.stepKey, r]));
    for (const prev of ONBOARDING_STEPS.slice(0, idx)) {
      const st = rows.get(prev)?.state;
      if (st !== 'done' && st !== 'skipped') {
        throw svcError('step_order', `이전 단계(${prev})를 먼저 끝내거나 건너뛰어야 합니다.`, {
          current: { blockedBy: prev },
        });
      }
    }
  }

  private assertNotBusy(p: ProjectRow): void {
    const b = this.busy.get(p.id);
    if (b) throw svcError('step_running', `${b.key} 단계가 실행 중입니다.`);
  }

  async run(
    ref: string,
    key: WizardStepKey,
    rawInput: unknown,
    actor: Actor,
  ): Promise<{ status: 200 | 202; step: WizardStepDto }> {
    const p = this.wizardProject(ref);
    if (!['folder', 'claude_init', 'github', 'settings'].includes(key)) {
      throw svcError('not_found', '실행할 수 없는 단계입니다.');
    }
    this.assertNotBusy(p);
    this.assertOrder(p, key);
    const cur = this.step(p, key);
    if (cur.state === 'done' || cur.state === 'skipped') {
      if (cur.state === 'skipped' && key !== 'folder') {
        // 건너뛴 단계를 다시 실행하는 것은 허용(결과가 아직 없음)
      } else {
        return { status: 200, step: cur }; // 재호출은 결과를 중복 생성하지 않는다
      }
    }
    switch (key) {
      case 'folder':
        return { status: 200, step: await this.runSync(p, key, {}, () => this.doFolder(p)) };
      case 'github': {
        const parsed = GithubRepoInputSchema.safeParse(rawInput);
        if (!parsed.success) throw zodToSvc(parsed.error);
        return {
          status: 200,
          step: await this.runSync(p, key, parsed.data, () => this.doGithub(p, parsed.data)),
        };
      }
      case 'settings': {
        const parsed = SettingsStepInputSchema.safeParse(rawInput);
        if (!parsed.success) throw zodToSvc(parsed.error);
        return {
          status: 200,
          step: await this.runSync(p, key, parsed.data, () =>
            this.doSettings(p, parsed.data.set, actor),
          ),
        };
      }
      default:
        return { status: 202, step: this.startClaudeInit(p, rawInput) };
    }
  }

  /** 즉시 처리 단계: running → done/failed. 실패는 `422 step_failed`(원인 문구 포함) */
  private async runSync(
    p: ProjectRow,
    key: WizardStepKey,
    input: unknown,
    fn: () => Promise<unknown>,
  ): Promise<WizardStepDto> {
    const abort = new AbortController();
    let finish!: () => void;
    const done = new Promise<void>((r) => (finish = r));
    this.busy.set(p.id, { key, abort, done });
    updateWizardStep(this.o.repo, p.id, key, { state: 'running', input, error: null });
    try {
      const result = await fn();
      updateWizardStep(this.o.repo, p.id, key, { state: 'done', result, error: null });
      this.o.bus.publish({
        type: 'wizard.step',
        projectId: p.id,
        data: { stepKey: key, state: 'done' },
      });
      return this.step(p, key);
    } catch (e) {
      const message = (e as Error).message;
      if ((e as { keepPending?: boolean }).keepPending) {
        updateWizardStep(this.o.repo, p.id, key, { state: 'pending', error: null });
        throw e;
      }
      updateWizardStep(this.o.repo, p.id, key, { state: 'failed', error: message });
      this.o.bus.publish({
        type: 'wizard.step',
        projectId: p.id,
        data: { stepKey: key, state: 'failed' },
      });
      if (e instanceof StepFailure)
        throw svcError('step_failed', message, { current: this.step(p, key) });
      throw e;
    } finally {
      this.busy.delete(p.id);
      finish();
    }
  }

  // ---- 2단계: 표준 폴더 ----

  private artifact(
    p: ProjectRow,
    kind: WizardArtifactRow['kind'],
    ref: string,
    content?: string,
  ): WizardArtifactRow {
    return addWizardArtifact(this.o.repo, {
      projectId: p.id,
      kind,
      ref,
      contentSha: content === undefined ? null : sha(content),
    });
  }

  private revertArtifacts(p: ProjectRow, list: WizardArtifactRow[]): void {
    for (const a of [...list].reverse()) {
      try {
        this.revertOne(p, a);
      } catch {
        /* 되돌리기 실패는 남은 항목 처리를 막지 않는다 */
      }
      markWizardArtifactReverted(this.o.repo, a.id);
    }
  }

  private revertOne(p: ProjectRow, a: WizardArtifactRow): void {
    const abs = a.kind === 'dir' && path.isAbsolute(a.ref) ? a.ref : path.join(p.folderPath, a.ref);
    const root = path.resolve(p.folderPath);
    const resolved = path.resolve(abs);
    if (resolved !== root && !resolved.startsWith(root + path.sep)) return;
    switch (a.kind) {
      case 'file':
        if (fs.existsSync(resolved)) fs.rmSync(resolved, { force: true });
        break;
      case 'git_init':
        fs.rmSync(path.join(root, '.git'), { recursive: true, force: true });
        break;
      case 'dir':
        try {
          fs.rmdirSync(resolved);
        } catch {
          /* 비어 있지 않으면 그대로 */
        }
        break;
      default:
        break;
    }
  }

  private async doFolder(p: ProjectRow): Promise<unknown> {
    const folder = p.folderPath;
    const made: WizardArtifactRow[] = [];
    const track = (a: WizardArtifactRow): void => void made.push(a);
    const live = () => listLiveWizardArtifacts(this.o.repo, p.id);
    try {
      if (!fs.existsSync(folder)) {
        fs.mkdirSync(folder, { recursive: true });
        track(this.artifact(p, 'dir', folder));
      }
      const ours = new Set(live().map((a) => a.ref));
      for (const n of fs.readdirSync(folder)) {
        if (
          n === '.git'
            ? !live().some((a) => a.kind === 'git_init')
            : !(ours.has(n) || STANDARD_DIRS.includes(n as never))
        ) {
          throw svcError('folder_not_empty', `폴더에 서버가 만들지 않은 항목이 있습니다: ${n}`);
        }
      }
      const files = this.templateFiles(p);
      for (const f of files) {
        const abs = path.join(folder, f.path);
        const dir = path.dirname(abs);
        if (!fs.existsSync(dir)) {
          fs.mkdirSync(dir, { recursive: true });
          track(this.artifact(p, 'dir', path.relative(folder, dir)));
        }
        const prior = live().find((a) => a.kind === 'file' && a.ref === f.path);
        if (fs.existsSync(abs)) {
          if (prior) continue;
          throw svcError('folder_not_empty', `이미 있는 파일입니다: ${f.path}`);
        }
        fs.writeFileSync(abs, f.content, { mode: 0o644 });
        track(this.artifact(p, 'file', f.path, f.content));
      }
      if (!fs.existsSync(path.join(folder, '.git'))) {
        await this.o.git.run(folder, ['init', '-b', 'main']);
        track(this.artifact(p, 'git_init', '.git'));
      }
      const hasCommit = live().some((a) => a.kind === 'commit');
      if (!hasCommit) {
        const name = await this.o.git.run(folder, ['config', 'user.name'], { allowFailure: true });
        const mail = await this.o.git.run(folder, ['config', 'user.email'], { allowFailure: true });
        if (name.stdout.trim() === '' || mail.stdout.trim() === '') {
          throw new StepFailure(
            'Git 작성자(user.name, user.email)가 설정되어 있지 않습니다. 호스트에서 `git config --global`로 설정하세요.',
          );
        }
        await this.o.git.run(folder, ['add', '--', ...files.map((f) => f.path)]);
        await this.o.git.run(folder, ['commit', '-m', INITIAL_COMMIT_MESSAGE]);
        const head = (await this.o.git.run(folder, ['rev-parse', 'HEAD'])).stdout.trim();
        this.artifact(p, 'commit', head);
      }
      return { files: files.map((f) => f.path), branch: 'main' };
    } catch (e) {
      this.revertArtifacts(p, made);
      if (e instanceof StepFailure || (e as { code?: string }).code !== undefined) throw e;
      const err = e as NodeJS.ErrnoException;
      throw new StepFailure(
        `표준 폴더를 만들지 못했습니다(${err.code ?? err.message}). 권한·디스크·Git 설정을 확인한 뒤 다시 시도하세요.`,
      );
    }
  }

  // ---- 3단계: claude 초기화 ----

  private startClaudeInit(p: ProjectRow, rawInput: unknown): WizardStepDto {
    const parsed = ClaudeInitInputSchema.safeParse(rawInput);
    if (!parsed.success) throw zodToSvc(parsed.error);
    if (!this.o.ai) throw svcError('unavailable', 'claude 실행기가 준비되지 않았습니다.');
    const ticket = findSetupTicket(this.o.repo, p.id);
    if (!ticket) throw svcError('not_found', '설정 티켓을 찾을 수 없습니다.');
    const input = parsed.data;
    updateWizardStep(this.o.repo, p.id, 'claude_init', { state: 'running', input, error: null });
    const abort = new AbortController();
    const done = this.runClaudeInit(p, ticket.id, ticket.key, input, abort.signal)
      .catch((e: unknown) => {
        updateWizardStep(this.o.repo, p.id, 'claude_init', {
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
            data: { stepKey: 'claude_init' },
          });
        } catch {
          /* 서버 종료 중에는 이벤트를 남기지 못할 수 있다 */
        }
      });
    this.busy.set(p.id, { key: 'claude_init', abort, done });
    return this.step(p, 'claude_init');
  }

  private async restoreClaudeMd(p: ProjectRow): Promise<void> {
    await this.o.git.run(p.folderPath, ['checkout', 'HEAD', '--', 'CLAUDE.md'], {
      allowFailure: true,
    });
  }

  private async runClaudeInit(
    p: ProjectRow,
    ticketId: string,
    ticketKey: string,
    input: {
      productDescription: string;
      constraints?: string | undefined;
      model?: string | undefined;
    },
    signal: AbortSignal,
  ): Promise<void> {
    const ai = this.o.ai as AiAdapter;
    const repo = this.o.repo;
    const eff = loadEffectiveSettings(repo, this.o.ctx, { projectId: p.id });
    const maxRetries = Number(eff.values['maxRetries'] ?? 2);
    const check = await checkProjectFolder(
      { git: this.o.git, lockProbe: this.o.lockProbe },
      p.folderPath,
    );
    const fail = async (msg: string, extra: unknown = {}): Promise<void> => {
      await this.restoreClaudeMd(p);
      updateWizardStep(repo, p.id, 'claude_init', { state: 'failed', error: msg, result: extra });
    };
    if (check.scriptLocked) {
      await fail('기존 스크립트가 폴더의 락을 잡고 있습니다.');
      return;
    }
    const job = enqueueJob(repo, {
      projectId: p.id,
      ticketId,
      kind: 'claude_init',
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
    const materials = [
      '작업 유형: claude_init',
      `제품 설명:\n${input.productDescription}`,
      input.constraints ? `기술 제약:\n${input.constraints}` : '',
      `기술 스택: ${p.stack}`,
      'CLAUDE.md의 개요·기술 스택·빌드·테스트 명령·컨벤션·폴더 구조 절을 채운다. 결과 JSON의 data는 빈 객체다.',
    ]
      .filter((s) => s !== '')
      .join('\n\n');
    const firstPrompt = assembleFirstPrompt({
      kind: 'claude_init',
      projectName: p.name,
      ticketKey,
      cwd: p.folderPath,
      writeScope: 'CLAUDE.md',
      portBase: ports.portBase,
      portEnd: ports.portEnd,
      persona: 'tech_writer',
      onConflict: 'auto',
      inputMaterials: materials,
    });
    let reason = '';
    let finalError = '실행이 완료로 판정되지 않았습니다.';
    let lastRunId: string | null = null;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      if (signal.aborted) {
        await fail('취소되었습니다.');
        finishJob(repo, job.id, 'canceled');
        return;
      }
      const logDir = path.join(this.o.dataRoot, 'logs', 'runs', repo.ids.next());
      const run = startRun(repo, {
        jobId: job.id,
        projectId: p.id,
        ticketId,
        sessionId,
        persona: 'tech_writer',
        config: { maxRetries, model: input.model ?? eff.values['model'] ?? null },
        input,
        logDir,
        model: input.model ?? null,
      });
      lastRunId = run.id;
      const prompt =
        attempt === 0
          ? firstPrompt
          : assembleResumePrompt({
              situation: 'retry',
              portBase: ports.portBase,
              portEnd: ports.portEnd,
              reason,
            });
      const model = input.model ?? (eff.values['model'] as string | null) ?? null;
      const res = await ai.run({
        runId: run.id,
        logDir,
        cwd: p.folderPath,
        prompt,
        sessionId,
        resume: attempt > 0,
        permissionStrategy: eff.values['permissionStrategy'] as 'bypass',
        maxTurns: Number(eff.values['maxTurns.step'] ?? 25),
        model,
        signal,
      });
      const s = res.summary;
      const limit = detectLimit({
        endedInError: res.exitCode !== 0 || s.isError,
        errorResultText: s.isError ? s.resultText : null,
        stderr: res.stderrTail,
        structuredHint: s.limitHint,
      });
      if (res.outcome === 'aborted') {
        finishRun(repo, run.id, {
          status: 'interrupted',
          interruptReason: 'cancel',
          exitCode: res.exitCode,
        });
        finishJob(repo, job.id, 'canceled');
        await fail('취소되었습니다.');
        return;
      }
      if (limit.reached) {
        finishRun(repo, run.id, {
          status: 'failed',
          exitCode: res.exitCode,
          failureSummary: '사용량 한도',
        });
        finishJob(repo, job.id, 'failed');
        await fail(
          `사용량 한도에 도달했습니다. 한도가 풀린 뒤 다시 실행하세요. (${limit.sourceText ?? ''})`,
          {
            runId: run.id,
            limit: true,
          },
        );
        return;
      }
      let ok = res.outcome === 'exited' && res.exitCode === 0 && !s.isError;
      reason = ok ? '' : res.outcome === 'exited' ? `종료 코드 ${res.exitCode}` : '시간 초과';
      // 변경 범위: CLAUDE.md만(08 3.1절). 그 밖의 변경은 되돌린다.
      const changed = await this.changedPaths(p.folderPath);
      const extra = changed.filter((c) => c !== 'CLAUDE.md');
      if (extra.length > 0) {
        await this.revertPaths(p.folderPath, extra);
        if (ok) {
          ok = false;
          reason = `허용 범위 밖 변경을 되돌렸습니다: ${extra.slice(0, 5).join(', ')}`;
        }
      }
      let out = null as ReturnType<typeof readAiOutput> | null;
      if (ok) {
        out = readAiOutput('claude_init', s);
        if (!out.ok) {
          ok = false;
          reason = `결과 형식 오류: ${out.errors.map((e) => `${e.path}: ${e.message}`).join('; ')}`;
        } else if (out.value.outcome !== 'completed') {
          ok = false;
          reason = `결과가 completed가 아님(${out.value.outcome})`;
        }
      }
      if (ok) {
        const text = fs.existsSync(path.join(p.folderPath, 'CLAUDE.md'))
          ? fs.readFileSync(path.join(p.folderPath, 'CLAUDE.md'), 'utf8')
          : '';
        const k = checkKindSpecific({
          kind: 'claude_init',
          claudeMdNonEmpty: text.trim() !== '',
        } as never);
        if (!k.ok) {
          ok = false;
          reason = k.reason;
        }
      }
      if (ok) {
        await this.o.git.run(p.folderPath, ['add', '--', 'CLAUDE.md']);
        const staged = await this.o.git.run(p.folderPath, ['diff', '--cached', '--quiet'], {
          allowFailure: true,
        });
        let head = (await this.o.git.run(p.folderPath, ['rev-parse', 'HEAD'])).stdout.trim();
        if (staged.code !== 0) {
          await this.o.git.run(p.folderPath, ['commit', '-m', CLAUDE_INIT_COMMIT_MESSAGE]);
          head = (await this.o.git.run(p.folderPath, ['rev-parse', 'HEAD'])).stdout.trim();
          this.artifact(p, 'commit', head);
        }
        finishRun(repo, run.id, {
          status: 'succeeded',
          exitCode: res.exitCode,
          turns: s.turns,
          costUsd: s.costUsd,
          headAfter: head,
        });
        finishJob(repo, job.id, 'succeeded');
        updateWizardStep(repo, p.id, 'claude_init', {
          state: 'done',
          error: null,
          result: { runId: run.id, commit: head },
        });
        return;
      }
      finalError = reason;
      finishRun(repo, run.id, { status: 'failed', exitCode: res.exitCode, failureSummary: reason });
    }
    finishJob(repo, job.id, 'failed');
    await fail(`claude 초기화에 실패했습니다: ${finalError}`, { runId: lastRunId });
  }

  private async changedPaths(cwd: string): Promise<string[]> {
    const r = await this.o.git.run(cwd, ['status', '--porcelain', '-z', '--untracked-files=all']);
    return r.stdout
      .split('\0')
      .filter((e) => e.length > 3)
      .map((e) => e.slice(3));
  }

  private async revertPaths(cwd: string, rels: string[]): Promise<void> {
    for (const rel of rels) {
      const tracked = await this.o.git.run(cwd, ['ls-files', '--error-unmatch', '--', rel], {
        allowFailure: true,
      });
      if (tracked.code === 0) {
        await this.o.git.run(cwd, ['checkout', 'HEAD', '--', rel], { allowFailure: true });
      } else {
        fs.rmSync(path.join(cwd, rel), { recursive: true, force: true });
      }
    }
  }

  // ---- 4단계: GitHub ----

  private async doGithub(
    p: ProjectRow,
    input: { owner: string; name: string; visibility: 'private' | 'public' },
  ): Promise<unknown> {
    const full = `${input.owner}/${input.name}`;
    const existing = listLiveWizardArtifacts(this.o.repo, p.id).find(
      (a) => a.kind === 'github_repo',
    );
    if (!existing) {
      const view = await this.o.gh.run(p.folderPath, ['repo', 'view', full, '--json', 'name'], {
        allowFailure: true,
      });
      if (view.code === 0)
        throw svcError('repo_exists', `이미 있는 저장소입니다: ${full}. 다른 이름을 입력하세요.`);
      const created = await createGithubRepo(this.o.gh, {
        name: full,
        visibility: input.visibility,
        sourceDir: p.folderPath,
      });
      if (!created.ok) {
        if (/already exists|name already/i.test(created.message)) {
          throw svcError('repo_exists', `이미 있는 저장소입니다: ${full}. 다른 이름을 입력하세요.`);
        }
        if (/auth|login|token|credential/i.test(created.message)) {
          throw new StepFailure(
            'GitHub 인증이 필요합니다. 호스트에서 `gh auth login`을 실행한 뒤 다시 시도하세요.',
          );
        }
        throw new StepFailure(`저장소를 만들지 못했습니다: ${created.message}`);
      }
      this.artifact(p, 'github_repo', full);
    } else if (existing.ref !== full) {
      throw svcError(
        'repo_exists',
        `이미 ${existing.ref} 저장소를 만들었습니다. 같은 이름으로 다시 시도하세요.`,
      );
    }
    const url = (
      await this.o.git.run(p.folderPath, ['remote', 'get-url', 'origin'], { allowFailure: true })
    ).stdout.trim();
    const ref = parseRemoteUrl(url);
    setProjectRemote(this.o.repo, p.id, {
      originUrl: url,
      githubOwner: ref?.owner ?? input.owner,
      githubRepo: ref?.repo ?? input.name,
    });
    const push = await this.o.git.run(p.folderPath, ['push', '-u', 'origin', 'main'], {
      allowFailure: true,
    });
    if (push.code !== 0) {
      throw new StepFailure(
        `저장소는 만들었지만 push에 실패했습니다. 다시 실행하면 push만 수행합니다: ${push.stderr.trim().slice(0, 300)}`,
      );
    }
    return { repo: full, visibility: input.visibility, url };
  }

  // ---- 5단계: 기타 설정 ----

  private async doSettings(
    p: ProjectRow,
    set: Record<string, unknown>,
    actor: Actor,
  ): Promise<unknown> {
    try {
      await this.o.settings.patch(
        { layer: 'project', projectId: p.id },
        { set, unset: [] },
        { userId: actor.userId, ip: actor.ip },
        { project: getProject(this.o.repo, p.id) as ProjectRow },
      );
    } catch (e) {
      // 항목별 오류는 그대로 돌려주고 단계는 `pending`으로 둔다(저장 전 상태 유지)
      updateWizardStep(this.o.repo, p.id, 'settings', { state: 'pending', error: null });
      throw Object.assign(e as Error, { keepPending: true });
    }
    return { saved: Object.keys(set) };
  }

  // ---- 건너뛰기·완료 ----

  skip(ref: string, key: WizardStepKey): WizardStepDto {
    const p = this.wizardProject(ref);
    if (!SKIPPABLE.includes(key))
      throw svcError('step_not_skippable', '건너뛸 수 없는 단계입니다.');
    this.assertNotBusy(p);
    this.assertOrder(p, key);
    const cur = this.step(p, key);
    if (cur.state === 'done') throw svcError('step_not_skippable', '이미 완료한 단계입니다.');
    updateWizardStep(this.o.repo, p.id, key, { state: 'skipped', error: null });
    return this.step(p, key);
  }

  async finish(ref: string, actor: Actor): Promise<ProjectRow> {
    const p = this.wizardProject(ref);
    this.assertNotBusy(p);
    this.assertOrder(p, 'finish');
    return this.completeSetup(p, actor, 'project.onboarding_finish');
  }

  /** 폴더 점검 → `active` 전환·설정 티켓 종료(온보딩·import 공용, 순서 확인은 호출자가 한다) */
  async completeSetup(p: ProjectRow, actor: Actor, auditAction: string): Promise<ProjectRow> {
    const check = await checkProjectFolder(
      { git: this.o.git, lockProbe: this.o.lockProbe },
      p.folderPath,
    );
    if (!check.ok) {
      saveProjectCheck(this.o.repo, p.id, check);
      throw svcError(
        'folder_check_failed',
        '폴더 점검에 실패했습니다. 항목을 해결한 뒤 다시 완료하세요.',
        {
          current: check,
        },
      );
    }
    const outbox = new Outbox();
    this.o.core.tx((r) => {
      saveProjectCheck(r, p.id, check, { status: 'active' });
      const t = findSetupTicket(r, p.id);
      if (t) {
        const row = getTicket(r, t.id);
        if (row && row.status === 'open') {
          this.o.core.applyTransition(
            r,
            row,
            { type: 'wizard_complete' },
            this.o.core.buildContext(r, row),
            {
              userId: actor.userId,
              outbox,
            },
          );
        }
      }
      updateWizardStep(r, p.id, 'finish', { state: 'done', error: null });
      appendAudit(r, {
        actorType: 'admin',
        actorId: actor.userId,
        action: auditAction,
        targetType: 'project',
        targetId: p.id,
        projectId: p.id,
        before: { status: 'setup' },
        after: { status: 'active' },
        result: 'success',
        ip: actor.ip,
      });
    });
    this.o.core.flush(outbox);
    this.o.bus.publish({ type: 'project.updated', projectId: p.id });
    return getProject(this.o.repo, p.id) as ProjectRow;
  }

  // ---- 취소 (03 4.3절) ----
  /** 취소 때의 DB 정리: 설정 티켓 종료·작업 취소·`deleted`·slug 해제·산출물 되돌림 표시(깃허브 저장소 제외) */
  abandonSetup(p: ProjectRow, actor: Actor, auditAction: string, after: unknown): void {
    const outbox = new Outbox();
    this.o.core.tx((r) => {
      const t = findSetupTicket(r, p.id);
      if (t) {
        const row = getTicket(r, t.id);
        if (row && row.status === 'open') {
          this.o.core.applyTransition(
            r,
            row,
            { type: 'wizard_cancel' },
            this.o.core.buildContext(r, row),
            {
              userId: actor.userId,
              outbox,
            },
          );
        }
      }
      for (const j of listJobsOfProject(r, p.id)) finishJob(r, j, 'canceled');
      updateProjectStatus(r, p.id, 'deleted');
      releaseSlug(r, p.id);
      for (const a of listLiveWizardArtifacts(r, p.id)) {
        if (a.kind !== 'github_repo') markWizardArtifactReverted(r, a.id);
      }
      appendAudit(r, {
        actorType: 'admin',
        actorId: actor.userId,
        action: auditAction,
        targetType: 'project',
        targetId: p.id,
        projectId: p.id,
        before: { status: 'setup' },
        after,
        result: 'success',
        ip: actor.ip,
      });
    });
    this.o.core.flush(outbox);
  }

  cancelPreview(ref: string): {
    artifacts: { kind: string; ref: string; willRevert: boolean; reason: string }[];
  } {
    const p = this.wizardProject(ref);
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
        return {
          kind: a.kind,
          ref: a.ref,
          willRevert: true,
          reason: '이 온보딩이 직접 만들었습니다.',
        };
      }),
    };
  }

  async cancel(
    ref: string,
    body: { deleteRepo: boolean },
    actor: Actor,
    opts: { assertReauth?: () => void } = {},
  ): Promise<{ results: CancelResult[] }> {
    const p0 = this.o.projects.resolve(ref);
    if (p0.isSystem === 1) throw svcError('system_project', '기본 프로젝트는 취소할 수 없습니다.');
    const p = this.wizardProject(ref);
    if (body.deleteRepo) opts.assertReauth?.();
    // 실행 중인 claude_init 중지
    const b = this.busy.get(p.id);
    if (b) {
      b.abort.abort();
      await b.done;
    }
    const arts = listLiveWizardArtifacts(this.o.repo, p.id);
    const results: CancelResult[] = [];
    const topDir = arts.find((a) => a.kind === 'dir' && a.ref === p.folderPath);
    if (fs.existsSync(p.folderPath)) {
      if (topDir) {
        const trash = path.join(
          this.o.dataRoot,
          'trash',
          `${p.slug}-${utcStamp(this.o.repo.clock.now())}`,
        );
        try {
          fs.mkdirSync(path.dirname(trash), { recursive: true, mode: 0o700 });
          fs.renameSync(p.folderPath, trash);
          addTrashEntry(this.o.repo, {
            projectId: p.id,
            kind: 'project_folder',
            originalPath: p.folderPath,
            trashPath: trash,
          });
          results.push({
            target: 'folder',
            ok: true,
            message: `폴더를 휴지통으로 옮겼습니다(30일 보관): ${trash}`,
            manualUrl: null,
          });
        } catch (e) {
          results.push({
            target: 'folder',
            ok: false,
            message: `폴더를 옮기지 못했습니다(${(e as NodeJS.ErrnoException).code ?? '오류'}).`,
            manualUrl: null,
          });
        }
      } else {
        this.revertArtifacts(
          p,
          arts.filter((a) => a.kind !== 'github_repo' && a.kind !== 'commit'),
        );
        results.push({
          target: 'folder',
          ok: true,
          message: '서버가 만든 파일과 .git만 삭제했습니다.',
          manualUrl: null,
        });
      }
    }
    this.abandonSetup(p, actor, 'project.onboarding_cancel', { deleteRepo: body.deleteRepo });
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

function zodToSvc(err: {
  issues: { path: PropertyKey[]; message: string }[];
}): ReturnType<typeof svcError> {
  return svcError('validation_failed', '입력값이 올바르지 않습니다.', {
    details: err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
  });
}

import { and, eq } from 'drizzle-orm';
import { jobs, tickets } from '../db/schema/index.js';

function findSetupTicket(deps: RepoDeps, projectId: string) {
  return deps.db
    .select()
    .from(tickets)
    .where(and(eq(tickets.projectId, projectId), eq(tickets.type, 'setup')))
    .get();
}

function listJobsOfProject(deps: RepoDeps, projectId: string): string[] {
  return deps.db
    .select({ id: jobs.id })
    .from(jobs)
    .where(and(eq(jobs.projectId, projectId)))
    .all()
    .map((j) => j.id);
}

export type { Db };
