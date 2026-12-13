import fs from 'node:fs';
import path from 'node:path';
import type {
  GooglePlayClient,
  PlayCallRecord,
  PlayTrackName,
  RemoteQuery,
} from '../adapters/deploy/google-play.js';
import { PlayApiError } from '../adapters/deploy/google-play.js';
import type { ToolRunner } from '../adapters/deploy/tool-runner.js';
import type { Spawner } from '../adapters/process/spawn.js';
import { loadEffectiveSettings } from '../config/index.js';
import type { EffectiveSettings } from '../config/merge.js';
import {
  appendAudit,
  createApproval,
  createComment,
  createRelease,
  createReleaseManualStep,
  finishCommandRun,
  getTicketBranch,
  startCommandRun,
  createTicket,
  findOpenReleaseTicketId,
  findReleaseByTag,
  getProject,
  getRelease,
  getTicket,
  listReleasesWithArtifacts,
  maxVersionCode,
  updateRelease,
  type JobRow,
  type ProjectRow,
  type ReleaseRow,
  type RepoDeps,
  type TicketRow,
} from '../db/repos/index.js';
import { appendTicketEvent } from '../db/repos/index.js';
import type {
  ExecutorMap,
  JobContext,
  JobExecutor,
  JobResult,
  RunnerHooks,
} from '../engine/job-runner.js';
import {
  buildCommitMessage,
  commitWorktree,
  createTicketWorktree,
  deleteMergedTicketBranch,
  hasOrigin,
  mergeTicketIntoDefault,
  pushDefaultBranch,
  resolveDefaultBasePoint,
  type GitContext,
} from '../engine/git/index.js';
import {
  applyLockfileVersion,
  applyVersionText,
  buildDeployEnv,
  checkVersionCode,
  computeBuildFilesDigest,
  clearAttemptArtifacts,
  defaultVersionFile,
  deleteArtifactDir,
  isValidVersionName,
  lastLines,
  maskSigningValues,
  nextPatchVersion,
  readVersionText,
  runReleaseBuild,
  selectExpiredArtifacts,
  storeArtifact,
  suggestVersionCode,
  verifyPinned,
  verifyStoredArtifact,
  type RetentionRow,
  type SigningValues,
  type VersionFileType,
} from '../engine/release/index.js';
import type { ModuleLogger } from '../logging/index.js';
import type { WorkflowEvent } from './events.js';
import { svcError } from './errors.js';
import { Outbox, type TicketCore } from './ticket-core.js';
import type { WorkflowContext } from './types.js';
import type { Track } from './release-types.js';
import {
  artifactTarget,
  checkReleaseApproval,
  classifyDeployFailure,
  manualGuide,
  trackValues,
  type ManualGuide,
} from './release-deploy.js';

// 10 2~7절·05 7절(FR-REL-1~5·13·14): 릴리즈 티켓의 생성과 `version`(RS-02·03)·`build`(RS-04)·`test`(RS-05) 작업 실행.
// 자동 단계에는 `claude`를 쓰지 않는다. 실패하면 로그 끝 200줄을 코멘트에 남기고 자동 재시도하지 않는다(10 5.1절).
// 승인 후의 머지·태그 push(`merge`)와 Google Play 업로드·반영 확인(`deploy`)은 10 7.2·8절(Step 55)에 따라
// 이 흐름이 맡는다. 두 작업 모두 실행 직전과 Play 쓰기 호출 직전에 승인 기록을 다시 확인한다(PIN-5, APR-2).

const TAIL_MAX = 16_000;
const FAIL_TAIL_LINES = 200;
const DEPLOY_STACKS: readonly VersionFileType[] = ['flutter', 'android', 'node', 'other'];

export interface ReleaseFlowOptions {
  core: TicketCore;
  gitCtx: GitContext;
  spawner: Spawner;
  /** 산출물 검사 도구(`jarsigner`·`keytool`·`java`) */
  tools: ToolRunner;
  dataRoot: string;
  homeDir: string;
  log: ModuleLogger;
  /** `server.env`의 `BUNDLETOOL_JAR` */
  bundletoolJar?: string | null;
  /** 업로드 키 서명 값(SEC-28: 복호화한 값). 없으면 서명 값을 주지 않는다. */
  signing?: (project: ProjectRow) => SigningValues | null;
  /** 등록한 업로드 키의 인증서 SHA-256(secret_refs의 지문) */
  uploadCertSha256?: (project: ProjectRow) => string | null;
  commandTimeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
  /** 빌드·시험 명령에 줄 부모 환경(시험에서 바꾼다) */
  baseEnv?: NodeJS.ProcessEnv;
  /**
   * Play 클라이언트 생성(서비스 계정 키는 여기서만 읽는다, 9.3절). 서비스 계정을 준비할 수 없으면 던진다.
   * `onCall`은 `command_runs.kind='deploy'`에 메서드·상태·사유를 기록하는 데 쓴다.
   */
  play?: (project: ProjectRow, onCall: (c: PlayCallRecord) => void) => GooglePlayClient;
  /** 8.4절: commit 직후 조회가 실패하면 30초, 2분, 10분 뒤 다시 조회한다 */
  verifyDelaysMs?: readonly number[];
}

export type { Track };

export interface CreateReleaseInput {
  title?: string;
  description?: string;
  priority?: 'low' | 'medium' | 'high' | 'urgent';
  versionName: string;
  versionCode?: number;
  track?: Track;
  userFraction?: number;
  releaseNotes?: Record<string, string>;
  buildFilesDigest?: string;
}

/** `releases.config_json`에 저장하는 입력 + `deploy.*` 스냅샷(A4) */
export interface ReleaseConfig {
  versionName: string;
  versionCode: number | null;
  track: Track | null;
  userFraction: number | null;
  releaseNotes: Record<string, string> | null;
  deploy: {
    target: 'none' | 'google_play';
    packageName: string | null;
    buildCommand: string;
    artifactPath: string;
    versionFile: string;
    stackType: VersionFileType;
  };
  testCommand: string;
  defaultBranch: string;
  /** SEC-35: 생성 시점의 `<기본>` 빌드 관련 파일 digest(있을 때만 빌드 전에 다시 비교) */
  buildFilesDigest?: string | null;
}

const NOTE_MAX = 500;

function tail(s: string): string {
  return s.length > TAIL_MAX ? s.slice(s.length - TAIL_MAX) : s;
}

function parseConfig(json: string): ReleaseConfig {
  return JSON.parse(json) as ReleaseConfig;
}

function stackOf(project: ProjectRow): VersionFileType {
  return (DEPLOY_STACKS as readonly string[]).includes(project.stack)
    ? (project.stack as VersionFileType)
    : 'other';
}

type Outcome =
  | { kind: 'version' }
  | { kind: 'build' }
  | { kind: 'test'; testCommandEmpty: boolean }
  | { kind: 'merged'; mergeSha: string; pushFailed: string | null }
  | {
      kind: 'deployed';
      track: string;
      versionCode: number;
      status: string;
      fraction: number | null;
    }
  | { kind: 'manual'; guide: ManualGuide };

const DEFAULT_VERIFY_DELAYS_MS: readonly number[] = [30_000, 120_000, 600_000];

export class ReleaseFlow {
  private readonly repo: RepoDeps;
  private readonly core: TicketCore;
  private readonly pending = new Map<string, Outcome>();
  private readonly tasks = new Set<Promise<void>>();

  constructor(private readonly o: ReleaseFlowOptions) {
    this.core = o.core;
    this.repo = o.core.repo;
  }

  /** 이 흐름이 맡는 작업 종류(큐 감독자의 `onJobEnded` 분기에 쓴다) */
  static owns(kind: JobRow['kind']): boolean {
    return kind === 'version' || kind === 'build' || kind === 'test' || kind === 'deploy';
  }

  /** `merge`는 일반 티켓과 종류를 같이 쓰므로 티켓 유형으로 구분한다. */
  ownsJob(job: Pick<JobRow, 'kind' | 'ticketId'>): boolean {
    if (ReleaseFlow.owns(job.kind)) return true;
    return job.kind === 'merge' && this.isReleaseTicket(job.ticketId);
  }

  isReleaseTicket(ticketId: string): boolean {
    return getTicket(this.repo, ticketId)?.type === 'release';
  }

  executors(): ExecutorMap {
    return {
      version: { execute: (ctx) => this.runVersion(ctx) },
      build: { execute: (ctx) => this.runBuild(ctx) },
      test: { execute: (ctx) => this.runTest(ctx) },
      deploy: { execute: (ctx) => this.runDeploy(ctx) },
    };
  }

  /** 릴리즈 티켓의 `merge` 작업 실행기(일반 티켓은 `IssueFlow`가 맡으므로 호출자가 갈라 준다). */
  mergeExecutor(): JobExecutor {
    return { execute: (ctx) => this.runMerge(ctx) };
  }

  hooks(): Pick<RunnerHooks, 'onJobEnded'> {
    return {
      onJobEnded: (job, result) => {
        const p = this.handleEnded(job, result)
          .catch((err: unknown) =>
            this.o.log.error('release.ended_failed', '릴리즈 작업 결과를 반영하지 못했습니다.', {
              err,
              jobId: job.id,
              ticketId: job.ticketId,
            }),
          )
          .finally(() => this.tasks.delete(p));
        this.tasks.add(p);
      },
    };
  }

  async idle(): Promise<void> {
    while (this.tasks.size > 0) await Promise.all([...this.tasks]);
  }

  // ───────── 공통 ─────────

  private settings(project: ProjectRow, ticket: TicketRow): EffectiveSettings {
    return loadEffectiveSettings(
      this.repo,
      { dataRoot: this.o.dataRoot, homeDir: this.o.homeDir },
      { projectId: project.id, ticketId: ticket.id },
    );
  }

  private fail(summary: string): JobResult {
    // 10 5.1절: 릴리즈 작업은 자동 재시도하지 않는다(08 7.3절).
    return { status: 'failed', retriesLeft: false, summary };
  }

  private apply(
    ticketId: string,
    event: WorkflowEvent,
    extra: (r: RepoDeps, row: TicketRow) => WorkflowContext = () => ({}),
    after?: (r: RepoDeps, row: TicketRow) => void,
  ): TicketRow | null {
    const outbox = new Outbox();
    try {
      const row = this.core.tx((r) => {
        const cur = getTicket(r, ticketId);
        if (!cur) return null;
        const ctx = { ...this.core.buildContext(r, cur), ...extra(r, cur) };
        const res = this.core.applyTransition(r, cur, event, ctx, { userId: null, outbox });
        after?.(r, res.row);
        return res.row;
      });
      this.core.flush(outbox);
      return row;
    } catch (err) {
      this.o.log.warn('release.transition_rejected', '티켓 전이를 적용하지 못했습니다.', {
        err,
        ticketId,
        event: event.type,
      });
      return null;
    }
  }

  // ───────── 생성(FR-REL-1) ─────────

  /** 10 3절: 입력을 검증하고 릴리즈 티켓과 `releases` 행을 만들고 첫 작업(`version`)을 등록한다. */
  async createReleaseTicket(
    projectRef: string,
    input: CreateReleaseInput,
    userId: string | null,
  ): Promise<{ ticket: TicketRow; config: ReleaseConfig }> {
    const project = this.core.resolveProject(projectRef);
    this.core.assertWritable(project);
    if (project.isSystem === 1) {
      throw svcError('system_project', '기본 프로젝트에서는 릴리즈를 만들 수 없습니다.');
    }
    if (project.status !== 'active') {
      throw svcError('project_not_active', '활성 프로젝트에서만 릴리즈를 만들 수 있습니다.');
    }
    if (findOpenReleaseTicketId(this.repo, project.id)) {
      throw svcError('release_in_progress', '종료되지 않은 릴리즈 티켓이 이미 있습니다.');
    }
    const eff = loadEffectiveSettings(
      this.repo,
      { dataRoot: this.o.dataRoot, homeDir: this.o.homeDir },
      { projectId: project.id },
    );
    const v = eff.values;
    const target = (v['deploy.target'] === 'google_play' ? 'google_play' : 'none') as
      'none' | 'google_play';
    const stackType = stackOf(project);
    const details: { path: string; message: string }[] = [];

    if (!isValidVersionName(input.versionName)) {
      details.push({ path: 'versionName', message: '예: 1.2.0 (숫자.숫자.숫자)' });
    }
    const hasCode = stackType === 'flutter' || stackType === 'android';
    let versionCode: number | null = null;
    if (hasCode) {
      versionCode =
        input.versionCode ??
        (await this.suggestCode(project, stackType, String(v['deploy.versionFile'] ?? '')));
      const chk = checkVersionCode(versionCode, { target, remoteMax: null });
      if (!chk.ok) {
        throw svcError(
          chk.code === 'version_code_too_low' ? 'version_code_too_low' : 'validation_failed',
          chk.message,
        );
      }
      const dbMax = maxVersionCode(this.repo, project.id);
      if (dbMax !== null && versionCode <= dbMax) {
        throw svcError(
          'version_code_too_low',
          `versionCode ${versionCode}은(는) 이전 릴리즈의 값 ${dbMax} 이하입니다.`,
        );
      }
    }
    let track: Track | null = null;
    let userFraction: number | null = null;
    let notes: Record<string, string> | null = null;
    if (target === 'google_play') {
      track = input.track ?? (v['deploy.track'] as Track);
      if (track === 'production') {
        userFraction = input.userFraction ?? 100;
        if (!(userFraction > 0 && userFraction <= 100)) {
          details.push({ path: 'userFraction', message: '0 초과 100 이하여야 합니다.' });
        }
      }
      notes = input.releaseNotes ?? null;
      if (!notes || !notes['ko-KR']?.trim()) {
        details.push({ path: 'releaseNotes.ko-KR', message: 'ko-KR 출시 노트는 필수입니다.' });
      } else {
        for (const [lang, text] of Object.entries(notes)) {
          if (text.length < 1 || text.length > NOTE_MAX) {
            details.push({
              path: `releaseNotes.${lang}`,
              message: `1~${NOTE_MAX}자여야 합니다.`,
            });
          }
        }
      }
    }
    if (details.length > 0) {
      throw svcError('validation_failed', '릴리즈 입력이 올바르지 않습니다.', { details });
    }
    const tagName = `v${input.versionName}`;
    if (
      findReleaseByTag(this.repo, project.id, tagName) ||
      (await this.tagExists(project, tagName))
    ) {
      throw svcError('tag_exists', `태그 ${tagName}이(가) 이미 있습니다.`);
    }

    const config: ReleaseConfig = {
      versionName: input.versionName,
      versionCode,
      track,
      userFraction,
      releaseNotes: notes,
      deploy: {
        target,
        packageName: (v['deploy.packageName'] as string | null) ?? null,
        buildCommand: String(v['deploy.buildCommand'] ?? ''),
        artifactPath: String(v['deploy.artifactPath'] ?? ''),
        versionFile: String(v['deploy.versionFile'] ?? '') || (defaultVersionFile(stackType) ?? ''),
        stackType,
      },
      testCommand: String(v['testCommand'] ?? ''),
      defaultBranch: String(v['git.defaultBranch'] ?? 'main'),
      buildFilesDigest: input.buildFilesDigest ?? null,
    };
    const outbox = new Outbox();
    const ticket = this.core.tx((r) => {
      const t = createTicket(r, {
        projectId: project.id,
        type: 'release',
        title: input.title?.trim() || `릴리즈 ${input.versionName}`,
        description: input.description ?? '',
        priority: input.priority ?? 'medium',
        origin: 'admin',
        createdBy: userId,
      });
      createRelease(r, {
        ticketId: t.id,
        projectId: project.id,
        configJson: JSON.stringify(config),
        deployTarget: target,
        track,
        versionName: input.versionName,
        versionCode,
        userFraction,
      });
      this.core.systemComment(
        r,
        t.id,
        `${t.key} 릴리즈 티켓이 생성되었습니다(${tagName}).`,
        'note',
        {
          event: 'created',
        },
      );
      appendTicketEvent(r, {
        ticketId: t.id,
        kind: 'transition',
        actor: 'human',
        event: 'create',
        toValue: 'open/none/-',
        userId,
      });
      this.core.registerJob(r, t);
      outbox.push({
        type: 'ticket.created',
        projectId: project.id,
        ticketId: t.id,
        data: { key: t.key },
      });
      return t;
    });
    this.core.flush(outbox);
    return { ticket, config };
  }

  private async tagExists(project: ProjectRow, tag: string): Promise<boolean> {
    const r = await this.o.gitCtx.git.run(
      project.folderPath,
      ['rev-parse', '--verify', '--quiet', `refs/tags/${tag}`],
      { allowFailure: true },
    );
    return r.code === 0;
  }

  /** 4.2절 1항 제안값(원격 최댓값은 Step 55의 Play 조회가 채운다) */
  private async suggestCode(
    project: ProjectRow,
    type: VersionFileType,
    versionFile: string,
  ): Promise<number> {
    const rel = versionFile || defaultVersionFile(type) || '';
    let fileValue: number | null = null;
    try {
      const text = fs.readFileSync(path.join(project.folderPath, rel), 'utf8');
      const r = readVersionText(type, text);
      if (r.ok) fileValue = r.versionCode;
    } catch {
      fileValue = null;
    }
    return suggestVersionCode({ fileValue, dbMax: maxVersionCode(this.repo, project.id) });
  }

  /** 현재 버전 파일의 versionName에서 patch+1(기본값, 읽을 수 없으면 null) */
  defaultVersionName(project: ProjectRow): string | null {
    const type = stackOf(project);
    const eff = loadEffectiveSettings(
      this.repo,
      { dataRoot: this.o.dataRoot, homeDir: this.o.homeDir },
      { projectId: project.id },
    );
    const rel = String(eff.values['deploy.versionFile'] ?? '') || defaultVersionFile(type) || '';
    if (!rel) return null;
    try {
      const r = readVersionText(type, fs.readFileSync(path.join(project.folderPath, rel), 'utf8'));
      return r.ok ? nextPatchVersion(r.versionName) : null;
    } catch {
      return null;
    }
  }

  // ───────── 작업 공통 ─────────

  private timeoutMs(eff: EffectiveSettings): number {
    return (
      this.o.commandTimeoutMs ??
      Math.max(1, Number(eff.values['commandTimeoutMinutes'] ?? 30)) * 60_000
    );
  }

  private async runShell(
    ctx: JobContext,
    cwd: string,
    command: string,
    env: Record<string, string>,
    timeoutMs: number,
    mask: SigningValues | null,
  ): Promise<{ code: number | null; tail: string; timedOut: boolean }> {
    let out = '';
    const push = (c: string): void => {
      out = tail(out + maskSigningValues(c, mask));
    };
    const proc = await this.o.spawner.spawn({
      command: 'bash',
      args: ['-c', command],
      cwd,
      env,
      stdin: '',
      onStdout: push,
      onStderr: push,
    });
    const handle = {
      pid: proc.pid,
      pgid: proc.pgid,
      startTicks: proc.startTicks,
      kill: (s: 'SIGTERM' | 'SIGKILL') => void proc.kill(s),
    };
    ctx.registerProcess(handle);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      proc.kill('SIGKILL');
    }, timeoutMs);
    const onAbort = (): void => void proc.kill('SIGTERM');
    ctx.signal.addEventListener('abort', onAbort, { once: true });
    try {
      const exit = await proc.exited;
      return { code: exit.code, tail: out, timedOut };
    } finally {
      clearTimeout(timer);
      ctx.signal.removeEventListener('abort', onAbort);
      ctx.unregisterProcess(handle);
    }
  }

  private async ensureWorktree(
    ticket: TicketRow,
    project: ProjectRow,
    eff: EffectiveSettings,
  ): Promise<{ ok: true; path: string } | { ok: false; message: string }> {
    const res = await createTicketWorktree(this.o.gitCtx, {
      projectId: project.id,
      projectDir: project.folderPath,
      slug: project.slug,
      worktreeRoot: String(eff.values['worktreeRoot']),
      ticketKey: ticket.key,
      ticketId: ticket.id,
      defaultBranch: String(eff.values['git.defaultBranch'] ?? 'main'),
      copyFiles: (eff.values['worktreeCopyFiles'] as string[] | undefined) ?? [],
    });
    return res.ok ? { ok: true, path: res.worktreePath } : { ok: false, message: res.message };
  }

  /** 실패 코멘트: 원인과 로그 끝 200줄(10 5.1절) */
  private failComment(ticketId: string, message: string, logTail: string): void {
    const body = [
      message,
      logTail ? `\n로그 끝 ${FAIL_TAIL_LINES}줄:\n${lastLines(logTail, FAIL_TAIL_LINES)}` : '',
    ]
      .join('')
      .slice(0, 12_000);
    createComment(this.repo, {
      ticketId,
      author: 'system',
      kind: 'error',
      body,
      source: 'server',
    });
  }

  // ───────── version (RS-02·03) ─────────

  /** RS-02 사전 점검 */
  private preflight(config: ReleaseConfig): string[] {
    const problems: string[] = [];
    if (config.deploy.target === 'google_play') {
      if (!this.o.bundletoolJar || !fs.existsSync(this.o.bundletoolJar)) {
        problems.push('`BUNDLETOOL_JAR`가 설정되지 않았거나 파일이 없습니다(server.env).');
      }
      if (!config.deploy.packageName) problems.push('`deploy.packageName`이 비어 있습니다.');
      if (!config.deploy.artifactPath) problems.push('`deploy.artifactPath`가 비어 있습니다.');
    }
    if (!config.deploy.buildCommand.trim()) problems.push('`deploy.buildCommand`가 비어 있습니다.');
    return problems;
  }

  private async runVersion(ctx: JobContext): Promise<JobResult> {
    const ticket = getTicket(this.repo, ctx.job.ticketId);
    const project = ticket ? getProject(this.repo, ticket.projectId) : undefined;
    const rel = ticket ? getRelease(this.repo, ticket.id) : undefined;
    if (!ticket || !project || !rel) return this.fail('티켓·프로젝트·릴리즈 기록을 찾을 수 없음');
    if (ticket.status === 'open') {
      const moved = this.apply(ticket.id, { type: 'assign' }, () => ({ dependenciesDone: true }));
      if (!moved) return this.fail('작업 배정 전이가 거부됨');
    }
    const config = parseConfig(rel.configJson);
    const problems = this.preflight(config);
    if (problems.length > 0) {
      return this.fail(`사전 점검 실패:\n${problems.map((p) => `- ${p}`).join('\n')}`);
    }
    const eff = this.settings(project, ticket);
    const wt = await this.ensureWorktree(ticket, project, eff);
    if (!wt.ok) return this.fail(`worktree 준비 실패: ${wt.message}`);
    const git = this.o.gitCtx.git;
    const cwd = wt.path;
    const tag = `v${config.versionName}`;

    // 다시 시작(T-REL-05): `versioning`에 태그가 남아 있으면 이전 시도의 것이다. 미push 태그를 지우고 시도를 늘려 처음부터 한다.
    let attemptNo = rel.attemptNo;
    if (rel.tagName) {
      if (rel.tagPushedAt !== null) return this.fail('이미 push한 태그라 다시 시작할 수 없습니다');
      await git.run(cwd, ['tag', '-d', rel.tagName], { allowFailure: true });
      if (rel.artifactPath) clearAttemptArtifacts(this.o.dataRoot, rel.artifactPath);
      attemptNo += 1;
      await this.resetToBase(cwd, project, eff);
      updateRelease(this.repo, ticket.id, {
        attemptNo,
        tagName: null,
        tagCommitSha: null,
        artifactPath: null,
        artifactSha256: null,
      });
    }
    if (await this.tagExists({ ...project, folderPath: cwd }, tag)) {
      return this.fail(`태그 ${tag}이(가) 이미 있습니다`);
    }

    const type = config.deploy.stackType;
    const versionRel = config.deploy.versionFile;
    if (versionRel) {
      const abs = path.join(cwd, versionRel);
      let text: string;
      try {
        text = fs.readFileSync(abs, 'utf8');
      } catch {
        if (type === 'other') text = '';
        else return this.fail(`버전 파일을 읽을 수 없습니다: ${versionRel}`);
      }
      if (type !== 'other' || text !== '') {
        const applied = applyVersionText(type, text, {
          versionName: config.versionName,
          versionCode: config.versionCode,
        });
        if (!applied.ok) return this.fail(applied.message);
        if (applied.changed) {
          fs.writeFileSync(abs, applied.text);
          if (type === 'node') this.updateLockfile(cwd, versionRel, config.versionName);
          const c = await commitWorktree(this.o.gitCtx, {
            projectId: project.id,
            worktreePath: cwd,
            expectedBranch: `ticket/${ticket.key}`,
            message: `chore(release): 버전 ${config.versionName} [${ticket.key}]`,
            ticketId: ticket.id,
            origin: 'server',
          });
          if (!c.ok) return this.fail(`버전 commit 실패: ${c.message}`);
        }
      }
    }
    const created = await git.run(
      cwd,
      ['tag', '-a', tag, '-m', `릴리즈 ${config.versionName}`, 'HEAD'],
      { allowFailure: true },
    );
    if (created.code !== 0) return this.fail(`태그 생성 실패: ${created.stderr.trim()}`);
    const sha = (await git.run(cwd, ['rev-parse', `refs/tags/${tag}^{commit}`])).stdout.trim();
    updateRelease(this.repo, ticket.id, { tagName: tag, tagCommitSha: sha });
    this.pending.set(ctx.job.id, { kind: 'version' });
    return { status: 'succeeded' };
  }

  private updateLockfile(cwd: string, versionRel: string, versionName: string): void {
    const lock = path.join(cwd, path.dirname(versionRel), 'package-lock.json');
    if (!fs.existsSync(lock)) return;
    const text = fs.readFileSync(lock, 'utf8');
    const next = applyLockfileVersion(text, versionName);
    if (next !== text) fs.writeFileSync(lock, next);
  }

  /** "다시 시작": 릴리즈 브랜치를 최신 `<기본>`에서 다시 시작한다(보존 방식은 09 7.2절) */
  private async resetToBase(
    cwd: string,
    project: ProjectRow,
    eff: EffectiveSettings,
  ): Promise<void> {
    const git = this.o.gitCtx.git;
    const base = await resolveDefaultBasePoint(
      git,
      project.folderPath,
      String(eff.values['git.defaultBranch'] ?? 'main'),
      await hasOrigin(git, project.folderPath),
    );
    if ('ref' in base) await git.run(cwd, ['reset', '--hard', base.ref], { allowFailure: true });
  }

  // ───────── build (RS-04) ─────────

  private async runBuild(ctx: JobContext): Promise<JobResult> {
    const ticket = getTicket(this.repo, ctx.job.ticketId);
    const project = ticket ? getProject(this.repo, ticket.projectId) : undefined;
    const rel = ticket ? getRelease(this.repo, ticket.id) : undefined;
    if (!ticket || !project || !rel) return this.fail('티켓·프로젝트·릴리즈 기록을 찾을 수 없음');
    if (!rel.tagName || !rel.tagCommitSha) return this.fail('버전 태그가 없습니다');
    const config = parseConfig(rel.configJson);
    const eff = this.settings(project, ticket);
    const wt = await this.ensureWorktree(ticket, project, eff);
    if (!wt.ok) return this.fail(`worktree 준비 실패: ${wt.message}`);
    const cwd = wt.path;
    const git = this.o.gitCtx.git;
    const tagSha = rel.tagCommitSha;
    // 태그 commit에 detach한다(10 5.1절).
    await git.run(cwd, ['checkout', '--detach', rel.tagName], { allowFailure: true });

    // 서명 값은 이 명령에만 준다. SEC-35: 생성 뒤 다른 티켓이 빌드 관련 파일을 바꿨으면 주지 않고 실패(재확인은 다시 시작).
    let signing: SigningValues | null = null;
    if (config.deploy.target === 'google_play') {
      const changed = await this.buildFilesChangedSinceBase(project, eff, config);
      if (changed) {
        return this.fail(
          '릴리즈 생성 뒤 기본 브랜치의 빌드 관련 파일이 바뀌어 서명 값을 전달하지 않았습니다. "다시 시작"에서 변경 목록을 다시 확인하세요.',
        );
      }
      signing = this.o.signing?.(project) ?? null;
      if (!signing) return this.fail('업로드 키 서명 값이 등록되지 않았습니다(9절)');
    }
    const env = buildDeployEnv({
      base: this.o.baseEnv ?? process.env,
      portSlot: ctx.portSlot,
      signing,
    });
    const release = ctx.acquireBuildSlot ? await ctx.acquireBuildSlot() : () => {};
    try {
      const timeout = this.timeoutMs(eff);
      const patchDir = path.join(this.o.dataRoot, 'logs', 'releases', ticket.key);
      const result = await runReleaseBuild({
        git,
        cwd,
        tag: rel.tagName,
        tagCommitSha: tagSha,
        buildCommand: config.deploy.buildCommand,
        artifactRel: config.deploy.artifactPath,
        target: config.deploy.target,
        signing,
        runCommand: (command) => this.runShell(ctx, cwd, command, env, timeout, signing),
        inspect: {
          expectedPackageName: config.deploy.packageName ?? '',
          expectedVersionName: config.versionName,
          expectedVersionCode: config.versionCode ?? 0,
          expectedCertSha256: this.o.uploadCertSha256?.(project) ?? null,
          bundletoolJar: this.o.bundletoolJar ?? '',
        },
        tools: this.o.tools,
        now: () => this.repo.clock.now(),
        sleep: this.o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))),
        patchDir,
      });
      if (ctx.abortKind())
        return { status: 'interrupted', reason: ctx.abortKind() === 'cancel' ? 'cancel' : 'stop' };
      if (!result.ok) {
        this.failComment(
          ticket.id,
          `릴리즈 빌드 실패(${result.stage}): ${result.message}`,
          result.tail,
        );
        return this.fail(result.message);
      }
      for (const w of result.warnings) {
        createComment(this.repo, {
          ticketId: ticket.id,
          author: 'system',
          kind: 'note',
          body: w,
          source: 'server',
        });
      }
      if (result.artifactAbs) {
        const stored = storeArtifact({
          dataRoot: this.o.dataRoot,
          slug: project.slug,
          ticketKey: ticket.key,
          attemptNo: rel.attemptNo,
          sourceAbs: result.artifactAbs,
          worktree: cwd,
          meta: {
            versionName: config.versionName,
            versionCode: config.versionCode,
            tagName: rel.tagName,
            commitSha: tagSha,
            buildCommand: config.deploy.buildCommand,
            toolVersions: {},
            builtAt: this.repo.clock.now(),
          },
        });
        if (!stored.ok) return this.fail(stored.message);
        updateRelease(this.repo, ticket.id, {
          artifactPath: stored.relDir,
          artifactSha256: stored.sha256,
        });
      }
      this.pending.set(ctx.job.id, { kind: 'build' });
      return { status: 'succeeded' };
    } finally {
      release();
    }
  }

  /**
   * SEC-35: 생성 때 확인한 빌드 관련 파일 digest(`config.buildFilesDigest`)와 지금 `<기본>`의 digest가 다르면 true.
   * 생성 때 digest를 받지 않았으면(비교 대상 없음) false.
   */
  private async buildFilesChangedSinceBase(
    project: ProjectRow,
    eff: EffectiveSettings,
    config: ReleaseConfig,
  ): Promise<boolean> {
    if (!config.buildFilesDigest) return false;
    const now = await computeBuildFilesDigest(
      this.o.gitCtx.git,
      project.folderPath,
      String(eff.values['git.defaultBranch'] ?? 'main'),
    );
    return now !== config.buildFilesDigest;
  }

  // ───────── test (RS-05) ─────────

  private async runTest(ctx: JobContext): Promise<JobResult> {
    const ticket = getTicket(this.repo, ctx.job.ticketId);
    const project = ticket ? getProject(this.repo, ticket.projectId) : undefined;
    const rel = ticket ? getRelease(this.repo, ticket.id) : undefined;
    if (!ticket || !project || !rel) return this.fail('티켓·프로젝트·릴리즈 기록을 찾을 수 없음');
    if (!rel.tagName || !rel.tagCommitSha) return this.fail('버전 태그가 없습니다');
    const config = parseConfig(rel.configJson);
    const eff = this.settings(project, ticket);
    const wt = await this.ensureWorktree(ticket, project, eff);
    if (!wt.ok) return this.fail(`worktree 준비 실패: ${wt.message}`);
    const cwd = wt.path;
    // PIN-1: 시험 직전 HEAD = 태그 = T, 깨끗한 worktree
    const pin = await verifyPinned(this.o.gitCtx.git, cwd, rel.tagName, rel.tagCommitSha, {
      requireClean: false,
    });
    if (!pin.ok) {
      this.failComment(ticket.id, `대상 commit 고정 확인 실패: ${pin.message}`, '');
      return this.fail(pin.message);
    }
    const command = config.testCommand.trim();
    if (command) {
      const env = buildDeployEnv({
        base: this.o.baseEnv ?? process.env,
        portSlot: ctx.portSlot,
        signing: null,
      });
      const release = await ctx.acquireBuildSlot();
      try {
        const r = await this.runShell(ctx, cwd, command, env, this.timeoutMs(eff), null);
        if (ctx.abortKind())
          return {
            status: 'interrupted',
            reason: ctx.abortKind() === 'cancel' ? 'cancel' : 'stop',
          };
        if (r.code !== 0) {
          const why = r.timedOut
            ? '시험이 제한 시간을 넘어 중단되었습니다'
            : `시험 명령이 종료 코드 ${r.code ?? '신호'}로 끝났습니다`;
          this.failComment(ticket.id, `최종 시험 실패: ${why}`, r.tail);
          return this.fail(why);
        }
      } finally {
        release();
      }
    }
    this.pending.set(ctx.job.id, { kind: 'test', testCommandEmpty: command === '' });
    return { status: 'succeeded' };
  }

  // ───────── 결과 → 전이 ─────────

  private async handleEnded(job: JobRow, result: JobResult): Promise<void> {
    const outcome = this.pending.get(job.id);
    this.pending.delete(job.id);
    const ticket = getTicket(this.repo, job.ticketId);
    if (!ticket) return;
    if (result.status === 'failed') {
      this.apply(ticket.id, { type: 'run_failed', retriesLeft: false }, undefined, (r) => {
        if (result.summary) {
          createComment(r, {
            ticketId: ticket.id,
            author: 'system',
            kind: 'error',
            body: `실패 원인: ${result.summary.slice(0, 1500)}`,
            source: 'server',
          });
        }
      });
      return;
    }
    if (result.status !== 'succeeded' || !outcome) return;
    switch (outcome.kind) {
      case 'version':
        this.moveOn(ticket.id, { type: 'version_committed' });
        return;
      case 'build':
        this.moveOn(ticket.id, { type: 'build_done' });
        return;
      case 'test':
        this.onTested(ticket, outcome.testCommandEmpty);
        return;
      case 'merged':
        await this.onMerged(ticket, outcome);
        return;
      case 'deployed':
        await this.onDeployed(ticket, outcome);
        return;
      case 'manual':
        this.onManualStep(ticket, outcome.guide);
        return;
    }
  }

  private moveOn(
    ticketId: string,
    event: WorkflowEvent,
    extra?: (r: RepoDeps, row: TicketRow) => WorkflowContext,
    after?: (r: RepoDeps, row: TicketRow) => void,
  ): TicketRow | null {
    return this.apply(ticketId, event, extra, (r, row) => {
      after?.(r, row);
      if (row.waitingFor === 'none' && !['done', 'canceled'].includes(row.status)) {
        this.core.registerJob(r, row);
      }
    });
  }

  /** T-REL-04: 시험 통과 → 배포 승인 요청(7.2절) */
  private onTested(ticket: TicketRow, testCommandEmpty: boolean): void {
    const rel = getRelease(this.repo, ticket.id);
    if (!rel?.tagCommitSha || !rel.tagName) return;
    const config = parseConfig(rel.configJson);
    this.apply(
      ticket.id,
      { type: 'test_passed' },
      () => ({ testCommandEmpty, deployTarget: config.deploy.target }),
      (r, row) => {
        const lines = [
          '배포 승인을 요청합니다.',
          `- 앱 ID: ${config.deploy.packageName ?? '-'}`,
          `- 버전: ${config.versionName}${config.versionCode !== null ? ` (${config.versionCode})` : ''}`,
          ...(config.track
            ? [
                `- 트랙: ${config.track}${config.userFraction !== null ? `, 출시 비율 ${config.userFraction}%` : ''}`,
              ]
            : []),
          `- 대상 commit: ${rel.tagCommitSha?.slice(0, 7)}, 태그: ${rel.tagName}`,
          ...(rel.artifactSha256 ? [`- 산출물 SHA-256: ${rel.artifactSha256}`] : []),
          ...(testCommandEmpty ? ['- 경고: 시험 명령 없음'] : []),
          '업로드한 versionCode는 다시 쓸 수 없고, 이미 받은 사용자의 앱은 되돌릴 수 없습니다.',
        ];
        const { comment } = createComment(r, {
          ticketId: row.id,
          author: 'system',
          kind: 'approval_request',
          body: lines.join('\n'),
          source: 'server',
          meta: {
            approvalKind: 'release',
            commitSha: rel.tagCommitSha,
            versionName: config.versionName,
            artifactSha256: rel.artifactSha256,
            testCommandEmpty,
          },
        });
        createApproval(r, {
          ticketId: row.id,
          kind: 'release',
          requestCommentId: comment.id,
          commitSha: rel.tagCommitSha as string,
          versionName: config.versionName,
          artifactSha256: rel.artifactSha256,
          track: config.track,
          userFraction: config.userFraction,
        });
      },
    );
  }

  // ───────── 승인 확인(7.2절 3항, PIN-5) ─────────

  /** 승인 기록·산출물 SHA-256이 맞으면 null, 아니면 사유. 어긋나면 감사 로그에 `denied`를 남긴다. */
  private approvalGuard(
    ticket: TicketRow,
    project: ProjectRow,
    rel: ReleaseRow,
    config: ReleaseConfig,
    stage: string,
  ): string | null {
    const chk = checkReleaseApproval(this.repo, ticket.id, {
      tagCommitSha: rel.tagCommitSha,
      versionName: config.versionName,
      artifactSha256: rel.artifactSha256,
    });
    let reason: string | null = chk.ok ? null : chk.reason;
    const art = artifactTarget(rel);
    if (!reason && config.deploy.target === 'google_play') {
      const file = art ? this.artifactFile(art.relDir) : null;
      if (!art || !file || !verifyStoredArtifact(this.o.dataRoot, art.relDir, file, art.sha256)) {
        reason = '보관한 산출물의 SHA-256이 승인 값과 다릅니다';
      }
    }
    if (!reason) return null;
    appendAudit(this.repo, {
      actorType: 'system',
      action: 'release.write_denied',
      targetType: 'ticket',
      targetId: ticket.id,
      projectId: project.id,
      after: { stage, reason },
      result: 'denied',
    });
    return `${stage} 직전 승인 확인 실패: ${reason}`;
  }

  /** `release.json`의 파일명(없으면 null) */
  private artifactFile(relDir: string): string | null {
    try {
      const j = JSON.parse(
        fs.readFileSync(path.join(this.o.dataRoot, relDir, 'release.json'), 'utf8'),
      ) as { file?: unknown };
      return typeof j.file === 'string' && j.file !== '' && path.basename(j.file) === j.file
        ? j.file
        : null;
    } catch {
      return null;
    }
  }

  // ───────── merge (RS-06): 승인 후 머지·태그 push ─────────

  private async runMerge(ctx: JobContext): Promise<JobResult> {
    const ticket = getTicket(this.repo, ctx.job.ticketId);
    const project = ticket ? getProject(this.repo, ticket.projectId) : undefined;
    const rel = ticket ? getRelease(this.repo, ticket.id) : undefined;
    if (!ticket || !project || !rel) return this.fail('티켓·프로젝트·릴리즈 기록을 찾을 수 없음');
    if (!rel.tagName || !rel.tagCommitSha) return this.fail('버전 태그가 없습니다');
    const config = parseConfig(rel.configJson);
    const denied = this.approvalGuard(ticket, project, rel, config, '머지');
    if (denied) {
      this.failComment(ticket.id, denied, '');
      return this.fail(denied);
    }
    const eff = this.settings(project, ticket);
    const wt = await this.ensureWorktree(ticket, project, eff);
    if (!wt.ok) return this.fail(`worktree 준비 실패: ${wt.message}`);
    const git = this.o.gitCtx.git;
    // PIN-4: 로컬 태그 = T, `ticket/<키>`가 T를 포함
    const pin = await verifyPinned(git, wt.path, rel.tagName, rel.tagCommitSha, {
      requireClean: false,
    });
    if (!pin.ok) {
      this.failComment(ticket.id, `대상 commit 고정 확인 실패: ${pin.message}`, '');
      return this.fail(pin.message);
    }
    const anc = await git.run(
      wt.path,
      ['merge-base', '--is-ancestor', rel.tagCommitSha, `ticket/${ticket.key}`],
      { allowFailure: true },
    );
    if (anc.code !== 0) return this.fail(`ticket/${ticket.key}가 태그 commit을 포함하지 않습니다`);
    // 빌드·시험은 태그 commit에서 하므로 HEAD가 분리되어 있을 수 있다. 머지는 티켓 브랜치에서 한다(09 5절 MC-5).
    const onBranch = (
      await git.run(wt.path, ['symbolic-ref', '-q', 'HEAD'], { allowFailure: true })
    ).stdout.trim();
    if (onBranch !== `refs/heads/ticket/${ticket.key}`) {
      const co = await git.run(wt.path, ['checkout', '-q', `ticket/${ticket.key}`], {
        allowFailure: true,
      });
      if (co.code !== 0) return this.fail(`ticket/${ticket.key}로 전환하지 못했습니다`);
    }

    const defaultBranch = String(eff.values['git.defaultBranch'] ?? 'main');
    const remote = await hasOrigin(git, project.folderPath);
    const res = await mergeTicketIntoDefault(this.o.gitCtx, {
      projectId: project.id,
      projectDir: project.folderPath,
      worktreePath: wt.path,
      ticketKey: ticket.key,
      ticketId: ticket.id,
      defaultBranch,
      remote,
      message: buildCommitMessage({
        kind: 'merge_default',
        summary: `릴리즈 ${config.versionName}`,
        ticketKey: ticket.key,
      }),
      isServerCommit: () => true,
      lastSyncedSha: project.lastSyncedCommit,
    });
    if (ctx.abortKind()) {
      return { status: 'interrupted', reason: ctx.abortKind() === 'cancel' ? 'cancel' : 'stop' };
    }
    if (!res.ok) {
      this.failComment(ticket.id, `머지 실패(${res.reason}): ${res.message}`, res.logTail ?? '');
      return this.fail(`머지 실패(${res.reason}): ${res.message}`);
    }
    // 승인 후에만 `<기본>`과 태그를 함께 push한다(원자적).
    const push = await pushDefaultBranch(this.o.gitCtx, {
      cwd: project.folderPath,
      defaultBranch,
      remote,
      mergeSha: res.mergeSha,
      tag: rel.tagName,
      ticketId: ticket.id,
    });
    if (push.ok && push.skipped !== 'no_remote') {
      updateRelease(this.repo, ticket.id, { tagPushedAt: this.repo.clock.now() });
    }
    this.pending.set(ctx.job.id, {
      kind: 'merged',
      mergeSha: res.mergeSha,
      pushFailed: push.ok ? null : push.message,
    });
    return { status: 'succeeded' };
  }

  private async onMerged(
    ticket: TicketRow,
    o: Extract<Outcome, { kind: 'merged' }>,
  ): Promise<void> {
    if (o.pushFailed) {
      this.apply(ticket.id, { type: 'push_failed' });
      return;
    }
    const rel = getRelease(this.repo, ticket.id);
    if (!rel) return;
    const config = parseConfig(rel.configJson);
    const valid = checkReleaseApproval(this.repo, ticket.id, {
      tagCommitSha: rel.tagCommitSha,
      versionName: config.versionName,
      artifactSha256: rel.artifactSha256,
    }).ok;
    const row = this.moveOn(
      ticket.id,
      { type: 'merge_done' },
      () => ({ deployTarget: config.deploy.target, releaseApprovalValid: valid }),
      (r) =>
        this.core.systemComment(
          r,
          ticket.id,
          `기본 브랜치에 머지하고 태그 ${rel.tagName}를 push했습니다(${o.mergeSha.slice(0, 8)}).`,
          'progress',
        ),
    );
    if (row?.status === 'done') await this.cleanupBranch(row);
  }

  /** 09 7절: 머지가 확인된 브랜치만 지운다. 못 지우면 경고만 남긴다. */
  private async cleanupBranch(ticket: TicketRow): Promise<void> {
    const project = getProject(this.repo, ticket.projectId);
    if (!project) return;
    const branch = getTicketBranch(this.repo, ticket.id);
    const eff = this.settings(project, ticket);
    const del = await deleteMergedTicketBranch(this.o.gitCtx, {
      projectId: project.id,
      projectDir: project.folderPath,
      worktreePath: branch?.worktreePath ?? null,
      ticketKey: ticket.key,
      ticketId: ticket.id,
      defaultBranch: String(eff.values['git.defaultBranch'] ?? 'main'),
      remote: await hasOrigin(this.o.gitCtx.git, project.folderPath),
      ticketDone: true,
    });
    if (!del.ok) {
      this.core.tx((r) =>
        this.core.systemComment(
          r,
          ticket.id,
          `브랜치를 삭제하지 못해 보존합니다: ${del.message}`,
          'note',
        ),
      );
    }
  }

  // ───────── deploy (RS-07~09): Google Play 업로드·반영 확인 ─────────

  /** Play 호출 1건을 `command_runs.kind='deploy'`에 남긴다(토큰·키 없음, 8.2절). */
  private recordPlayCall(ctx: JobContext, c: PlayCallRecord): void {
    try {
      const row = startCommandRun(this.repo, {
        jobId: ctx.job.id,
        kind: 'deploy',
        command: c.method,
        logPath: '',
      });
      const ok = c.status !== null && c.status >= 200 && c.status < 400;
      finishCommandRun(this.repo, row.id, {
        status: ok ? 'succeeded' : 'failed',
        exitCode: c.status,
      });
      if (!ok && c.reason) {
        this.o.log.warn('release.play_call_failed', 'Play 호출이 실패했습니다.', {
          method: c.method,
          status: c.status,
          reason: c.reason,
        });
      }
    } catch (err) {
      this.o.log.warn('release.play_record_failed', 'Play 호출 기록을 남기지 못했습니다.', { err });
    }
  }

  private interrupted(ctx: JobContext): JobResult | null {
    const k = ctx.abortKind();
    return k ? { status: 'interrupted', reason: k === 'cancel' ? 'cancel' : 'stop' } : null;
  }

  private async runDeploy(ctx: JobContext): Promise<JobResult> {
    const ticket = getTicket(this.repo, ctx.job.ticketId);
    const project = ticket ? getProject(this.repo, ticket.projectId) : undefined;
    const rel = ticket ? getRelease(this.repo, ticket.id) : undefined;
    if (!ticket || !project || !rel) return this.fail('티켓·프로젝트·릴리즈 기록을 찾을 수 없음');
    const config = parseConfig(rel.configJson);
    const packageName = config.deploy.packageName;
    const versionCode = config.versionCode;
    const track = config.track as PlayTrackName | null;
    if (config.deploy.target !== 'google_play' || !packageName || versionCode === null || !track) {
      return this.fail('Google Play 배포 설정(앱 ID·versionCode·트랙)이 없습니다');
    }
    const art = artifactTarget(rel);
    const fileName = art ? this.artifactFile(art.relDir) : null;
    if (!art || !fileName) return this.fail('보관한 산출물을 찾을 수 없습니다');
    const abs = path.join(this.o.dataRoot, art.relDir, fileName);
    const mapping = path.join(this.o.dataRoot, art.relDir, 'mapping.txt');

    // 1단계: 승인 확인, 산출물 SHA-256 재확인
    const first = this.approvalGuard(ticket, project, rel, config, '배포');
    if (first) {
      this.failComment(ticket.id, first, '');
      return this.fail(first);
    }
    if (!this.o.play) return this.fail('Google Play 어댑터가 설정되지 않았습니다');
    let play: GooglePlayClient;
    try {
      play = this.o.play(project, (c) => this.recordPlayCall(ctx, c));
    } catch (err) {
      const msg = `Play 서비스 계정을 준비하지 못했습니다: ${(err as Error).message}`;
      this.failComment(ticket.id, msg, '');
      return this.fail(msg);
    }
    const guard = (stage: string): string | null => {
      const cur = getRelease(this.repo, ticket.id) ?? rel;
      return this.approvalGuard(ticket, project, cur, config, stage);
    };
    const values = (draft: boolean): ReturnType<typeof trackValues> =>
      trackValues({
        track,
        versionCode,
        versionName: config.versionName,
        percent: config.userFraction,
        releaseNotes: config.releaseNotes,
        draft,
      });
    const guideCtx = { packageName, versionCode, track };
    const manual = (id: Parameters<typeof manualGuide>[0], detail?: string): JobResult => {
      this.pending.set(ctx.job.id, {
        kind: 'manual',
        guide: manualGuide(id, { ...guideCtx, ...(detail ? { detail } : {}) }),
      });
      return { status: 'succeeded' };
    };
    const failWith = (message: string): JobResult => {
      this.failComment(ticket.id, message, '');
      return this.fail(message);
    };

    // 재실행은 항상 원격 조회부터(8.4절)
    const wanted = values(false).release.status;
    const remote = await play.queryRemote({ versionCode, track, expectedStatus: wanted });
    if (remote.state === 'unknown') {
      const f = classifyDeployFailure(remote.errorKind ?? 'other', remote.reason ?? '');
      if (f.kind === 'manual') return manual(f.guideId, f.detail);
      return failWith(
        `Play 원격 상태를 조회하지 못해 자동으로 다시 올리지 않습니다. 콘솔에서 확인한 뒤 "재시도"하세요.\n${f.message}`,
      );
    }
    if (remote.bundleSha256 && remote.bundleSha256 !== art.sha256) {
      return failWith(
        `같은 versionCode(${versionCode})의 다른 산출물이 Play에 있습니다. "취소" 후 더 큰 versionCode로 새 릴리즈 티켓을 만드세요.`,
      );
    }
    if (remote.state === 'present') return this.markVerified(ctx, rel, track, versionCode, remote);

    // 2~7단계. `partial`(번들은 있고 트랙에 없음)이면 5단계부터, `absent`면 2단계부터.
    let editId: string | null = null;
    let committed = false;
    let draft = false;
    let review = false;
    try {
      const stop0 = this.interrupted(ctx);
      if (stop0) return stop0;
      editId = await play.insertEdit();
      updateRelease(this.repo, ticket.id, { remoteRef: editId });
      if (remote.state === 'absent') {
        const g = guard('번들 업로드');
        if (g) return failWith(g);
        updateRelease(this.repo, ticket.id, { deployState: 'uploading' });
        const bundle = await play.uploadBundle(editId, abs);
        if (bundle.versionCode !== versionCode || bundle.sha256 !== art.sha256) {
          await play.deleteEdit(editId);
          return failWith(
            `업로드 응답이 보관 값과 다릅니다(versionCode ${bundle.versionCode}, SHA-256 ${bundle.sha256.slice(0, 12)}…). 올린 번들을 확인한 뒤 "취소"하고 새 릴리즈를 만드세요.`,
          );
        }
        if (fs.existsSync(mapping)) await play.uploadDeobfuscation(editId, versionCode, mapping);
      }
      updateRelease(this.repo, ticket.id, { deployState: 'uploaded' });
      const gTrack = guard('트랙 변경');
      if (gTrack) return failWith(gTrack);
      try {
        await play.updateTrack(editId, track, values(false).release);
      } catch (err) {
        if (!(err instanceof PlayApiError) || err.kind !== 'draft_only') throw err;
        draft = true;
        await play.updateTrack(editId, track, values(true).release);
      }
      await play.validate(editId);
      const gCommit = guard('edit commit');
      if (gCommit) return failWith(gCommit);
      const stop1 = this.interrupted(ctx);
      if (stop1) return stop1;
      committed = true; // commit 요청을 보낸 뒤에는 결과가 불확실해도 edit을 지우지 않는다.
      try {
        await play.commit(editId);
      } catch (err) {
        if (!(err instanceof PlayApiError)) throw err;
        if (err.kind === 'not_sendable') {
          review = true;
          await play.commit(editId, { changesNotSentForReview: true });
        } else if (err.kind === 'draft_only' && !draft) {
          draft = true;
          committed = false;
          await play.updateTrack(editId, track, values(true).release);
          committed = true;
          await play.commit(editId);
        } else if (!err.retryable) {
          committed = false;
          throw err;
        }
        // 네트워크·5xx·429: commit은 자동 반복하지 않고 아래 조회로 판정한다.
      }
    } catch (err) {
      if (editId && !committed) await play.deleteEdit(editId);
      if (err instanceof PlayApiError) {
        if (err.kind === 'version_conflict') {
          return failWith(
            `versionCode ${versionCode}가 이미 사용되었습니다. 원격 상태를 확인한 뒤 "재시도"하거나, 다른 산출물이면 "취소" 후 더 큰 versionCode로 새 릴리즈를 만드세요.\n${err.message}`,
          );
        }
        const f = classifyDeployFailure(err.kind, err.message);
        return f.kind === 'manual' ? manual(f.guideId, f.detail) : failWith(f.message);
      }
      return failWith(`Play 배포 중 예기치 않은 오류: ${(err as Error).message}`);
    }

    // 8.4절: commit 직후 조회, 실패하면 30초·2분·10분 뒤 다시
    const expected = values(draft).release.status;
    let seen: RemoteQuery | null = null;
    for (const delay of [0, ...(this.o.verifyDelaysMs ?? DEFAULT_VERIFY_DELAYS_MS)]) {
      if (delay > 0) await (this.o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))))(delay);
      const q = await play.queryRemote({ versionCode, track, expectedStatus: expected });
      if (q.state === 'present') {
        seen = q;
        break;
      }
    }
    if (!seen) {
      updateRelease(this.repo, ticket.id, { deployState: 'unknown' });
      return manual('G-VERIFY');
    }
    const result = this.markVerified(ctx, rel, track, versionCode, seen);
    if (draft || review) {
      // 반영은 되었지만 사람이 콘솔에서 이어 가야 한다(8.3절): 완료 후 알림은 수동 단계로.
      return manual(draft ? 'G-DRAFT' : 'G-REVIEW');
    }
    return result;
  }

  private markVerified(
    ctx: JobContext,
    rel: ReleaseRow,
    track: string,
    versionCode: number,
    q: RemoteQuery,
  ): JobResult {
    const fraction = q.userFraction ?? (q.status === 'completed' ? 1 : null);
    updateRelease(this.repo, rel.ticketId, {
      deployState: 'verified',
      verifiedAt: this.repo.clock.now(),
      rolloutStatus: q.status ?? null,
      userFraction: fraction,
    });
    this.pending.set(ctx.job.id, {
      kind: 'deployed',
      track,
      versionCode,
      status: q.status ?? 'completed',
      fraction,
    });
    return { status: 'succeeded' };
  }

  private async onDeployed(
    ticket: TicketRow,
    o: Extract<Outcome, { kind: 'deployed' }>,
  ): Promise<void> {
    const rel = getRelease(this.repo, ticket.id);
    if (!rel) return;
    const config = parseConfig(rel.configJson);
    const valid = checkReleaseApproval(this.repo, ticket.id, {
      tagCommitSha: rel.tagCommitSha,
      versionName: config.versionName,
      artifactSha256: rel.artifactSha256,
    }).ok;
    const row = this.moveOn(
      ticket.id,
      { type: 'deploy_verified' },
      () => ({ releaseApprovalValid: valid }),
      (r) =>
        this.core.systemComment(
          r,
          ticket.id,
          [
            `Google Play \`${o.track}\` 트랙에 versionCode ${o.versionCode}가 반영된 것을 API로 확인했습니다(상태 ${o.status}${o.fraction !== null ? `, 비율 ${o.fraction}` : ''}).`,
            '이것은 "API 상 트랙에 반영됨"을 뜻하며 심사 통과와 스토어 노출 완료를 뜻하지 않습니다.',
          ].join('\n'),
          'progress',
        ),
    );
    if (row?.status === 'done') await this.cleanupBranch(row);
  }

  /** T-REL-10: 사람이 해야 하는 단계. 가이드 5개 절을 코멘트와 `release_manual_steps`에 남긴다. */
  private onManualStep(ticket: TicketRow, guide: ManualGuide): void {
    this.apply(ticket.id, { type: 'manual_step_required' }, undefined, (r, row) => {
      createReleaseManualStep(r, {
        ticketId: row.id,
        guideId: guide.guideId,
        instructions: guide.instructions,
        verifyHint: guide.verifyHint,
      });
      this.core.systemComment(
        r,
        row.id,
        `## [수동 단계 ${guide.guideId}] ${guide.title}\n\n${guide.instructions}\n\n확인 방법(서버): ${guide.verifyHint}`,
        'note',
      );
    });
  }

  // ───────── 산출물 보관 기간(10 6절) ─────────

  /** 만료된 보관물을 지운다. `releases` 행과 SHA-256은 남기고 경로만 비운다. 지운 수를 돌려준다. */
  purgeExpiredArtifacts(): number {
    const now = this.repo.clock.now();
    const rows: (RetentionRow & { rel: string })[] = [];
    for (const r of listReleasesWithArtifacts(this.repo)) {
      rows.push({
        ticketId: r.ticketId,
        projectId: r.projectId,
        attemptNo: r.attemptNo,
        artifactPath: r.artifactPath,
        status: r.status,
        endedAt: r.completedAt,
        superseded: false,
        rel: r.artifactPath as string,
      });
    }
    let n = 0;
    for (const e of selectExpiredArtifacts(rows, now)) {
      const row = rows.find((x) => x.ticketId === e.ticketId);
      if (!row) continue;
      if (deleteArtifactDir(this.o.dataRoot, row.rel)) {
        updateRelease(this.repo, e.ticketId, { artifactPath: null });
        n++;
      }
    }
    return n;
  }
}
