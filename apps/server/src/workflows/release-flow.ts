import fs from 'node:fs';
import { eq } from 'drizzle-orm';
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
import { releaseManualSteps } from '../db/schema/index.js';
import type { EffectiveSettings } from '../config/merge.js';
import {
  appendAudit,
  enqueueJob,
  getActiveJobForTicket,
  listApprovals,
  listAuditByTarget,
  listReleaseManualSteps,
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
  getComment,
  getProject,
  getRelease,
  getTicket,
  listReleasesByProject,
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
import { makeSetupRunner } from '../engine/setup-runner.js';
import { clipFailureSummary } from './failure-text.js';
import {
  applyLockfileVersion,
  applyVersionText,
  buildDeployEnv,
  checkVersionCode,
  computeBuildFilesDigest,
  BUILD_FILE_RE,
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
  checkRollout,
  isHigherTrack,
  manualGuide,
  renderGuideDoc,
  sameRolloutState,
  trackValues,
  type ManualGuide,
  type ManualGuideId,
  type RolloutAction,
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

/** 12 9.1절 `Release` */
export interface ReleaseDto {
  ticketId: string;
  projectId: string;
  attemptNo: number;
  deployTarget: 'none' | 'google_play';
  track: Track | null;
  versionName: string | null;
  versionCode: number | null;
  requestedUserFraction: number | null;
  releaseNotes: Record<string, string> | null;
  tagName: string | null;
  tagCommitSha: string | null;
  tagPushedAt: number | null;
  artifact: {
    fileName: string;
    sizeBytes: number;
    sha256: string;
    certSha256: string | null;
    expired: boolean;
  } | null;
  deployState: ReleaseRow['deployState'];
  userFraction: number | null;
  rolloutStatus: string | null;
  verifiedAt: number | null;
  updatedAt: number;
  manualSteps: {
    id: string;
    guideId: string;
    instructions: string;
    verifyHint: string;
    completedAt: number | null;
    completedBy: string | null;
    createdAt: number;
  }[];
}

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

const ROLLOUT_LABEL: Record<RolloutAction, string> = {
  increase: '비율 확대',
  halt: '출시 중단',
  resume: '출시 재개',
  complete: '전체 출시',
};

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
  | { kind: 'manual'; guides: ManualGuide[] }
  | { kind: 'rollout'; summary: string }
  | {
      kind: 'promoted';
      track: string;
      versionCode: number;
      status: string;
      fraction: number | null;
    };

/** `deploy` 작업 payload: 없으면 일반 배포, 있으면 done 이후의 출시 조절·승격(8.5·8.6절) */
export type DeployPayload =
  | {
      rollout: {
        action: RolloutAction;
        userFraction?: number;
        expected: { status: string; userFraction: number | null };
      };
    }
  | { promotion: { approvalId: string } };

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
    userId: string | null = null,
  ): TicketRow | null {
    const outbox = new Outbox();
    try {
      const row = this.core.tx((r) => {
        const cur = getTicket(r, ticketId);
        if (!cur) return null;
        const ctx = { ...this.core.buildContext(r, cur), ...extra(r, cur) };
        const res = this.core.applyTransition(r, cur, event, ctx, { userId, outbox });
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
    ctx: JobContext,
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
      // 10 9절: setupCommand에는 서명 값을 주지 않는다.
      runSetup: makeSetupRunner({
        spawner: this.o.spawner,
        command: eff.values['setupCommand'],
        timeoutMs: this.timeoutMs(eff),
        env: buildDeployEnv({
          base: this.o.baseEnv ?? process.env,
          portSlot: ctx.portSlot,
          signing: null,
        }),
        ctx,
      }),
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
    const wt = await this.ensureWorktree(ctx, ticket, project, eff);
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
    const wt = await this.ensureWorktree(ctx, ticket, project, eff);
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
    const wt = await this.ensureWorktree(ctx, ticket, project, eff);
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
    if (result.status === 'failed' && ticket.status === 'done') {
      // done 이후의 출시 조절·승격 실패는 상태를 바꾸지 않고 코멘트로 남긴다(8.5·8.6절).
      this.core.tx((r) =>
        this.core.systemComment(
          r,
          ticket.id,
          `출시 관리 작업이 실패했습니다: ${clipFailureSummary(result.summary ?? '')}`,
          'error',
        ),
      );
      this.core.bus.publish({
        type: 'release.updated',
        projectId: ticket.projectId,
        ticketId: ticket.id,
        data: {},
      });
      return;
    }
    if (result.status === 'failed') {
      this.apply(ticket.id, { type: 'run_failed', retriesLeft: false }, undefined, (r) => {
        if (result.summary) {
          createComment(r, {
            ticketId: ticket.id,
            author: 'system',
            kind: 'error',
            body: `실패 원인: ${clipFailureSummary(result.summary)}`,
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
        this.onManualStep(ticket, outcome.guides);
        return;
      case 'rollout':
      case 'promoted':
        this.onRolloutDone(ticket, outcome);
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
    const wt = await this.ensureWorktree(ctx, ticket, project, eff);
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
    const post = await this.runPostDeploy(ctx);
    if (post) return post;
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
      // 10 10.1절: 배포 승인 전후와 무관하게 서비스 계정 문제는 `failed` + G-SA 가이드(재개 조건 "재시도")
      const g = manualGuide('G-SA', {
        packageName,
        versionCode,
        track,
        detail: (err as Error).message,
      });
      this.failComment(
        ticket.id,
        `${renderGuideDoc(g, { ticketKey: ticket.key, packageName, versionName: config.versionName, versionCode })}\n\n확인 방법(서버): ${g.verifyHint}`,
        '',
      );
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
    const manual = (id: ManualGuideId, detail?: string): JobResult => {
      const ids = id === 'G-APP' ? this.appGuides(ticket) : [id];
      this.pending.set(ctx.job.id, {
        kind: 'manual',
        guides: ids.map((g) =>
          manualGuide(g, { ...guideCtx, ...(detail && g === id ? { detail } : {}) }),
        ),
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
    // 10 10.3절 G-DRAFT 재개 조건: 완료 알림 + 트랙 조회에서 status≠draft
    if (this.lastCompletedGuides(ticket.id).has('G-DRAFT')) {
      const any = await play.queryRemote({ versionCode, track });
      if (any.state === 'present' && any.status === 'draft') {
        return manual('G-DRAFT', '트랙의 릴리즈가 아직 초안(draft) 상태입니다.');
      }
      if (any.state === 'present' && any.status && any.status !== 'draft') {
        return this.markVerified(ctx, rel, track, versionCode, any);
      }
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

  /** T-REL-10: 사람이 해야 하는 단계. 한 번에 여러 항목이면 한 문서에 순서 번호로 담고 행은 항목별로 만든다(10 10.1절). */
  private onManualStep(ticket: TicketRow, guides: ManualGuide[]): void {
    const rel = getRelease(this.repo, ticket.id);
    const config = rel ? parseConfig(rel.configJson) : null;
    const head = {
      ticketKey: ticket.key,
      packageName: config?.deploy.packageName ?? '-',
      versionName: config?.versionName ?? '-',
      versionCode: config?.versionCode ?? null,
    };
    this.apply(ticket.id, { type: 'manual_step_required' }, undefined, (r, row) => {
      for (const g of guides) {
        createReleaseManualStep(r, {
          ticketId: row.id,
          guideId: g.guideId,
          instructions: g.instructions,
          verifyHint: g.verifyHint,
        });
      }
      const docs = guides.map((g, i) => {
        const doc = renderGuideDoc(g, head);
        return guides.length > 1 ? doc.replace('## [수동 단계', `## ${i + 1}. [수동 단계`) : doc;
      });
      const checks = guides.map((g) => `- ${g.guideId}: ${g.verifyHint}`).join('\n');
      this.core.systemComment(
        r,
        row.id,
        `${docs.join('\n\n---\n\n')}\n\n확인 방법(서버):\n${checks}`,
        'note',
        { event: 'manual_step', guideIds: guides.map((g) => g.guideId) },
      );
    });
  }

  // ───────── 수동 단계 완료(T-REL-11, 12 9.3절) ─────────

  /**
   * "완료 알림": 열린 항목 전체를 한 번에 닫고 `deploying`으로 돌아가 `deploy` 작업을 다시 등록한다.
   * 서버가 확인할 수 있는 항목은 다시 `deploy` 작업이 원격을 조회해 확인하고, 실패하면 새 대기로 알린다.
   */
  completeManualSteps(
    ticketRef: string,
    input: { stepIds: string[]; note?: string | undefined },
    userId: string,
  ): TicketRow {
    const { ticket } = this.core.writableTicket(ticketRef);
    if (ticket.type !== 'release') {
      throw svcError('action_not_allowed', '릴리즈 티켓이 아닙니다.');
    }
    if (ticket.waitingFor === 'action' && ticket.holdReason === 'paused') {
      throw svcError('ticket_paused', '일시정지된 티켓입니다. 먼저 "재개"하세요.');
    }
    if (ticket.status !== 'manual_step') {
      throw svcError('action_not_allowed', '수동 단계 대기 중인 릴리즈가 아닙니다.');
    }
    const open = listReleaseManualSteps(this.repo, ticket.id).filter((x) => x.completedAt === null);
    const want = new Set(input.stepIds);
    if (open.length === 0 || open.length !== want.size || open.some((x) => !want.has(x.id))) {
      throw svcError('stale_target', '열린 수동 단계가 바뀌었습니다. 화면을 새로 고치세요.', {
        current: { stepIds: open.map((x) => x.id) },
      });
    }
    const guideIds = open.map((x) => x.guideId);
    const row = this.apply(
      ticket.id,
      { type: 'manual_step_complete' },
      undefined,
      (r, cur) => {
        const now = r.clock.now();
        for (const st of open) {
          r.db
            .update(releaseManualSteps)
            .set({ completedAt: now, completedBy: userId })
            .where(eq(releaseManualSteps.id, st.id))
            .run();
        }
        const note = input.note?.trim();
        if (note) {
          createComment(r, {
            ticketId: cur.id,
            author: 'admin',
            kind: 'note',
            body: note,
            source: 'web',
            userId,
            meta: { event: 'manual_step_note', guideIds },
          });
        }
        const unchecked = guideIds.filter(
          (g) => g === 'G-LISTING' || g === 'G-FORMS' || g === 'G-ACCESS',
        );
        this.core.systemComment(
          r,
          cur.id,
          `수동 단계 ${guideIds.join('·')} 완료 알림을 받았습니다.${
            unchecked.length > 0
              ? ` ${unchecked.join('·')}은(는) 서버가 확인할 수 없어 관리자 확인으로 처리합니다.`
              : ''
          } 배포를 다시 확인합니다.`,
          'progress',
        );
        if (guideIds.includes('G-LISTING') || guideIds.includes('G-FORMS')) {
          appendAudit(r, {
            actorType: 'admin',
            actorId: userId,
            action: 'release.store_checked',
            targetType: 'project',
            targetId: cur.projectId,
            projectId: cur.projectId,
            after: { ticketId: cur.id, guideIds },
            result: 'success',
          });
        }
      },
      userId,
    );
    if (!row) throw svcError('action_not_allowed', '지금은 완료 알림을 처리할 수 없습니다.');
    this.core.bus.publish({
      type: 'release.updated',
      projectId: row.projectId,
      ticketId: row.id,
      data: {},
    });
    return row;
  }

  /** 8.3절: 최초 업로드 전(앱 없음)이면 G-APP과 함께 G-LISTING·G-FORMS를 한 문서로 만든다. */
  private appGuides(ticket: TicketRow): ManualGuideId[] {
    const checked = listAuditByTarget(this.repo, 'project', ticket.projectId).some(
      (a) => a.action === 'release.store_checked',
    );
    return checked ? ['G-APP'] : ['G-APP', 'G-LISTING', 'G-FORMS'];
  }

  /** 가장 최근 대기에서 닫힌 항목의 가이드 ID(재개 조건 판정용) */
  private lastCompletedGuides(ticketId: string): Set<string> {
    const steps = listReleaseManualSteps(this.repo, ticketId);
    if (steps.length === 0) return new Set();
    const latest = Math.max(...steps.map((x) => x.createdAt));
    return new Set(
      steps
        .filter((x) => x.createdAt === latest && x.completedAt !== null)
        .map((x) => x.guideId)
        .filter((g): g is string => g !== null),
    );
  }

  // ───────── 출시 관리(8.5절)·승격(8.6절) ─────────

  private playFor(project: ProjectRow): GooglePlayClient {
    if (!this.o.play)
      throw svcError('remote_unavailable', 'Google Play 어댑터가 설정되지 않았습니다.');
    try {
      return this.o.play(project, () => undefined);
    } catch (err) {
      throw svcError('remote_unavailable', `Play에 연결할 수 없습니다: ${(err as Error).message}`);
    }
  }

  private deployedRelease(ticketRef: string): {
    ticket: TicketRow;
    project: ProjectRow;
    rel: ReleaseRow;
    config: ReleaseConfig;
    track: PlayTrackName;
    versionCode: number;
  } {
    const { ticket, project } = this.core.writableTicket(ticketRef);
    const rel = ticket.type === 'release' ? getRelease(this.repo, ticket.id) : undefined;
    if (!rel) throw svcError('not_found', '릴리즈 기록이 없습니다.');
    const config = parseConfig(rel.configJson);
    if (
      ticket.status !== 'done' ||
      rel.deployState !== 'verified' ||
      config.deploy.target !== 'google_play' ||
      config.versionCode === null ||
      !config.track
    ) {
      throw svcError('not_deployed', 'Google Play에 반영이 확인된 완료 릴리즈가 아닙니다.');
    }
    return {
      ticket,
      project,
      rel,
      config,
      track: config.track as PlayTrackName,
      versionCode: config.versionCode,
    };
  }

  /** "출시 관리"를 열 때: Play의 현재 트랙 값을 조회한다. 실패하면 `502 remote_unavailable` */
  async getRollout(ticketRef: string): Promise<{
    track: string;
    versionCode: number;
    status: string;
    userFraction: number | null;
    checkedAt: number;
  }> {
    const d = this.deployedRelease(ticketRef);
    const play = this.playFor(d.project);
    const q = await play.queryRemote({ versionCode: d.versionCode, track: d.track });
    if (q.state === 'unknown') {
      throw svcError(
        'remote_unavailable',
        `Play 트랙을 조회하지 못했습니다: ${q.reason ?? ''}`.trim(),
      );
    }
    if (q.state !== 'present' || !q.status) {
      throw svcError(
        'not_deployed',
        `Play의 ${d.track} 트랙에 versionCode ${d.versionCode}가 없습니다(콘솔에서 바뀌었을 수 있습니다).`,
      );
    }
    return {
      track: d.track,
      versionCode: d.versionCode,
      status: q.status,
      userFraction: q.userFraction ?? (q.status === 'completed' ? 1 : null),
      checkedAt: this.repo.clock.now(),
    };
  }

  /** 버튼 1회마다 `deploy` 작업 1건(티켓 상태는 `done` 유지, 12 9.3절) */
  async requestRollout(
    ticketRef: string,
    input: {
      action: RolloutAction;
      userFraction?: number | undefined;
      expected: { status: string; userFraction: number | null };
    },
    userId: string,
  ): Promise<{ jobId: string }> {
    const d = this.deployedRelease(ticketRef);
    if (d.track !== 'production') {
      throw svcError('action_not_allowed', '단계적 출시 조절은 production 트랙에서만 합니다.');
    }
    if (getActiveJobForTicket(this.repo, d.ticket.id)) {
      throw svcError('job_running', '이 릴리즈에 진행 중인 배포 작업이 있습니다.');
    }
    const now = await this.getRollout(ticketRef);
    if (
      !sameRolloutState(
        {
          status: input.expected.status as 'inProgress',
          userFraction: input.expected.userFraction,
        },
        now,
      )
    ) {
      throw svcError('stale_target', '콘솔에서 이미 바뀌었습니다. 현재 값을 확인하세요.', {
        current: { status: now.status, userFraction: now.userFraction },
      });
    }
    const chk = checkRollout(
      { status: now.status as 'inProgress', userFraction: now.userFraction },
      { action: input.action, userFraction: input.userFraction },
    );
    if (!chk.ok) throw svcError(chk.code, chk.message);
    const payload: DeployPayload = {
      rollout: {
        action: input.action,
        ...(input.userFraction !== undefined ? { userFraction: input.userFraction } : {}),
        expected: { status: now.status, userFraction: now.userFraction },
      },
    };
    const job = this.core.tx((r) => {
      const j = enqueueJob(r, {
        projectId: d.ticket.projectId,
        ticketId: d.ticket.id,
        kind: 'deploy',
        resource: 'other',
        payload,
      });
      this.core.systemComment(
        r,
        d.ticket.id,
        `출시 관리: ${ROLLOUT_LABEL[input.action]}${input.userFraction !== undefined ? ` (${Math.round(input.userFraction * 100)}%)` : ''}을(를) 요청했습니다(현재 ${now.status}${now.userFraction !== null ? ` ${Math.round(now.userFraction * 100)}%` : ''}).`,
        'progress',
        { event: 'rollout_requested', action: input.action },
      );
      appendAudit(r, {
        actorType: 'admin',
        actorId: userId,
        action: `release.rollout_${input.action}`,
        targetType: 'ticket',
        targetId: d.ticket.id,
        projectId: d.ticket.projectId,
        before: { status: now.status, userFraction: now.userFraction },
        after: { userFraction: input.userFraction ?? null },
        result: 'success',
      });
      return j;
    });
    this.core.bus.publish({
      type: 'release.updated',
      projectId: d.ticket.projectId,
      ticketId: d.ticket.id,
      data: {},
    });
    return { jobId: job.id };
  }

  /** 8.6절: 완료한 릴리즈를 상위 트랙으로 올리는 승인 요청(새 `approvals` 행). 티켓 상태는 바꾸지 않는다. */
  async requestPromotion(
    ticketRef: string,
    input: {
      track: Track;
      userFraction?: number | undefined;
      releaseNotes: Record<string, string>;
    },
    userId: string,
  ): Promise<{ approvalId: string }> {
    const d = this.deployedRelease(ticketRef);
    if (!isHigherTrack(d.track, input.track)) {
      throw svcError('track_not_higher', `현재 트랙(${d.track})보다 높은 트랙만 고를 수 있습니다.`);
    }
    if (getActiveJobForTicket(this.repo, d.ticket.id)) {
      throw svcError('job_running', '이 릴리즈에 진행 중인 배포 작업이 있습니다.');
    }
    if (listApprovals(this.repo, d.ticket.id, 'release').some((a) => a.state === 'pending')) {
      throw svcError('approval_pending', '처리 대기 중인 승인 요청이 있습니다.');
    }
    const details: { path: string; message: string }[] = [];
    if (
      input.track === 'production' &&
      input.userFraction !== undefined &&
      !(input.userFraction > 0 && input.userFraction <= 1)
    ) {
      details.push({ path: 'userFraction', message: '0 초과 1 이하여야 합니다.' });
    }
    if (!input.releaseNotes['ko-KR']?.trim()) {
      details.push({ path: 'releaseNotes.ko-KR', message: 'ko-KR 출시 노트는 필수입니다.' });
    }
    for (const [lang, text] of Object.entries(input.releaseNotes)) {
      if (text.length < 1 || text.length > NOTE_MAX) {
        details.push({ path: `releaseNotes.${lang}`, message: `1~${NOTE_MAX}자여야 합니다.` });
      }
    }
    if (details.length > 0)
      throw svcError('validation_failed', '승격 입력이 올바르지 않습니다.', { details });
    // 번들이 Play에 없으면 승격을 거부한다.
    const play = this.playFor(d.project);
    const q = await play.queryRemote({ versionCode: d.versionCode, track: d.track });
    if (q.state === 'unknown') {
      throw svcError('remote_unavailable', `Play를 조회하지 못했습니다: ${q.reason ?? ''}`.trim());
    }
    if (q.state === 'absent') {
      throw svcError(
        'bundle_not_found',
        `Play에 versionCode ${d.versionCode} 번들이 없어 승격할 수 없습니다.`,
      );
    }
    if (!d.rel.tagCommitSha) throw svcError('not_deployed', '대상 commit 기록이 없습니다.');
    const fraction = input.track === 'production' ? (input.userFraction ?? 1) : null;
    const out = this.core.tx((r) => {
      const lines = [
        '승격(상위 트랙 반영) 승인을 요청합니다.',
        `- 앱 ID: ${d.config.deploy.packageName ?? '-'}`,
        `- 버전: ${d.config.versionName} (${d.versionCode})`,
        `- 현재 트랙 ${d.track} → 대상 트랙 ${input.track}${fraction !== null ? `, 출시 비율 ${Math.round(fraction * 100)}%` : ''}`,
        `- 대상 commit: ${d.rel.tagCommitSha?.slice(0, 7)}, 태그: ${d.rel.tagName ?? '-'}`,
        ...(d.rel.artifactSha256 ? [`- 산출물 SHA-256: ${d.rel.artifactSha256}`] : []),
        '승인하면 번들을 다시 올리지 않고 트랙만 변경합니다.',
      ];
      const { comment } = createComment(r, {
        ticketId: d.ticket.id,
        author: 'system',
        kind: 'approval_request',
        body: lines.join('\n'),
        source: 'server',
        meta: {
          approvalKind: 'release',
          promotion: true,
          commitSha: d.rel.tagCommitSha,
          versionName: d.config.versionName,
          artifactSha256: d.rel.artifactSha256,
          fromTrack: d.track,
          releaseNotes: input.releaseNotes,
        },
      });
      const a = createApproval(r, {
        ticketId: d.ticket.id,
        kind: 'release',
        requestCommentId: comment.id,
        commitSha: d.rel.tagCommitSha as string,
        versionName: d.config.versionName,
        artifactSha256: d.rel.artifactSha256,
        track: input.track,
        userFraction: fraction,
      });
      appendAudit(r, {
        actorType: 'admin',
        actorId: userId,
        action: 'release.promotion_requested',
        targetType: 'ticket',
        targetId: d.ticket.id,
        projectId: d.ticket.projectId,
        after: { from: d.track, to: input.track, userFraction: fraction },
        result: 'success',
      });
      return a;
    });
    this.core.bus.publish({
      type: 'approval.updated',
      projectId: d.ticket.projectId,
      ticketId: d.ticket.id,
      data: { approvalId: out.id },
    });
    return { approvalId: out.id };
  }

  /**
   * 승격 승인 직후(DialogService) 호출: `deploy` 작업을 등록한다. 호출자의 트랜잭션 안에서 부른다.
   * 승격 대상 트랙·비율·출시 노트는 `approvals` 행과 요청 코멘트 meta에서 읽는다.
   */
  static promotionPayload(approvalId: string): DeployPayload {
    return { promotion: { approvalId } };
  }

  private onRolloutDone(
    ticket: TicketRow,
    o: Extract<Outcome, { kind: 'rollout' | 'promoted' }>,
  ): void {
    this.core.tx((r) =>
      this.core.systemComment(
        r,
        ticket.id,
        o.kind === 'rollout'
          ? o.summary
          : `승격을 반영했습니다: ${o.track} 트랙 versionCode ${o.versionCode} (상태 ${o.status}${o.fraction !== null ? `, 비율 ${Math.round(o.fraction * 100)}%` : ''}). API 상 반영을 뜻하며 심사 통과를 뜻하지 않습니다.`,
        'progress',
      ),
    );
    this.core.bus.publish({
      type: 'release.updated',
      projectId: ticket.projectId,
      ticketId: ticket.id,
      data: {},
    });
  }

  /** `deploy` 작업 payload가 출시 조절·승격이면 처리한다(아니면 null). */
  private async runPostDeploy(ctx: JobContext): Promise<JobResult | null> {
    if (!ctx.job.payloadJson) return null;
    let payload: DeployPayload;
    try {
      payload = JSON.parse(ctx.job.payloadJson) as DeployPayload;
    } catch {
      return null;
    }
    const ticket = getTicket(this.repo, ctx.job.ticketId);
    const project = ticket ? getProject(this.repo, ticket.projectId) : undefined;
    const rel = ticket ? getRelease(this.repo, ticket.id) : undefined;
    if (!ticket || !project || !rel) return this.fail('티켓·프로젝트·릴리즈 기록을 찾을 수 없음');
    const config = parseConfig(rel.configJson);
    const versionCode = config.versionCode;
    const baseTrack = config.track as PlayTrackName | null;
    if (versionCode === null || !baseTrack) return this.fail('Google Play 배포 기록이 없습니다');
    if (!this.o.play) return this.fail('Google Play 어댑터가 설정되지 않았습니다');
    let play: GooglePlayClient;
    try {
      play = this.o.play(project, (c) => this.recordPlayCall(ctx, c));
    } catch (err) {
      return this.fail(`Play 서비스 계정을 준비하지 못했습니다: ${(err as Error).message}`);
    }
    let editId: string | null = null;
    let committed = false;
    try {
      if ('rollout' in payload) {
        const req = payload.rollout;
        // 실행 직전에 트랙을 다시 조회: 콘솔에서 이미 바뀌었으면 실행하지 않는다.
        const cur = await play.queryRemote({ versionCode, track: baseTrack });
        if (cur.state !== 'present' || !cur.status) {
          return this.fail('Play 트랙에서 이 버전을 확인하지 못해 실행하지 않았습니다.');
        }
        const now = { status: cur.status, userFraction: cur.userFraction ?? null };
        if (
          !sameRolloutState(
            {
              status: req.expected.status as 'inProgress',
              userFraction: req.expected.userFraction,
            },
            now,
          )
        ) {
          return this.fail(
            `콘솔에서 이미 바뀌어 실행하지 않았습니다(현재 ${now.status}${now.userFraction !== null ? ` ${Math.round(now.userFraction * 100)}%` : ''}).`,
          );
        }
        const chk = checkRollout(
          { status: cur.status, userFraction: now.userFraction },
          { action: req.action, userFraction: req.userFraction },
        );
        if (!chk.ok) return this.fail(chk.message);
        const g = this.approvalGuard(ticket, project, rel, config, '출시 조절');
        if (g) return this.fail(g);
        editId = await play.insertEdit();
        const entry = {
          name: config.versionName,
          versionCodes: [String(versionCode)],
          status: chk.entry.status,
          ...(chk.entry.status === 'inProgress' &&
          chk.entry.userFraction !== null &&
          chk.entry.userFraction !== undefined
            ? { userFraction: chk.entry.userFraction }
            : {}),
        };
        await play.updateTrack(editId, baseTrack, entry);
        await play.validate(editId);
        committed = true;
        await play.commit(editId);
        const after = await play.queryRemote({
          versionCode,
          track: baseTrack,
          expectedStatus: chk.entry.status,
        });
        if (after.state !== 'present') {
          return this.fail(
            '반영 요청은 보냈지만 Play 트랙에서 확인하지 못했습니다. 출시 관리를 다시 열어 현재 값을 확인하세요.',
          );
        }
        const fraction = after.userFraction ?? (after.status === 'completed' ? 1 : null);
        updateRelease(this.repo, ticket.id, {
          rolloutStatus: after.status ?? null,
          userFraction: fraction,
        });
        this.pending.set(ctx.job.id, {
          kind: 'rollout',
          summary: `출시 관리: ${ROLLOUT_LABEL[req.action]}을(를) 반영했습니다(현재 ${after.status}${fraction !== null ? ` ${Math.round(fraction * 100)}%` : ''}).`,
        });
        return { status: 'succeeded' };
      }
      // 승격: 승인 확인 후 번들 업로드 없이 트랙만 바꾼다(8.3절 5~7단계 + 8.4절).
      const approval = listApprovals(this.repo, ticket.id, 'release').find(
        (a) => a.id === payload.promotion.approvalId,
      );
      if (!approval || approval.state !== 'approved' || !approval.track) {
        return this.fail('승격 승인 기록이 없거나 승인되지 않았습니다');
      }
      if (
        approval.commitSha !== rel.tagCommitSha ||
        approval.artifactSha256 !== rel.artifactSha256
      ) {
        return this.fail('승인한 대상(commit·산출물 SHA-256)이 현재 릴리즈와 일치하지 않습니다');
      }
      const target = approval.track as PlayTrackName;
      const notes = this.promotionNotes(approval.requestCommentId, config);
      const percent =
        target === 'production' && approval.userFraction !== null
          ? approval.userFraction * 100
          : null;
      const vals = trackValues({
        track: target,
        versionCode,
        versionName: config.versionName,
        percent,
        releaseNotes: notes,
      });
      const remote = await play.queryRemote({
        versionCode,
        track: target,
        expectedStatus: vals.release.status,
      });
      if (remote.state === 'present') {
        const fr = remote.userFraction ?? (remote.status === 'completed' ? 1 : null);
        this.pending.set(ctx.job.id, {
          kind: 'promoted',
          track: target,
          versionCode,
          status: remote.status ?? 'completed',
          fraction: fr,
        });
        return { status: 'succeeded' };
      }
      if (remote.state === 'absent' || remote.state === 'unknown') {
        return this.fail(
          remote.state === 'absent'
            ? `Play에 versionCode ${versionCode} 번들이 없어 승격할 수 없습니다.`
            : `Play를 조회하지 못해 승격하지 않았습니다. 잠시 뒤 다시 요청하세요. ${remote.reason ?? ''}`.trim(),
        );
      }
      editId = await play.insertEdit();
      await play.updateTrack(editId, target, vals.release);
      await play.validate(editId);
      committed = true;
      await play.commit(editId);
      const after = await play.queryRemote({
        versionCode,
        track: target,
        expectedStatus: vals.release.status,
      });
      if (after.state !== 'present') {
        return this.fail(
          '승격 요청은 보냈지만 Play 트랙에서 확인하지 못했습니다. 콘솔에서 확인하세요.',
        );
      }
      const fr = after.userFraction ?? (after.status === 'completed' ? 1 : null);
      this.pending.set(ctx.job.id, {
        kind: 'promoted',
        track: target,
        versionCode,
        status: after.status ?? 'completed',
        fraction: fr,
      });
      return { status: 'succeeded' };
    } catch (err) {
      if (editId && !committed) await play.deleteEdit(editId);
      return this.fail(`Play 호출 실패: ${(err as Error).message}`);
    }
  }

  private promotionNotes(
    requestCommentId: string,
    config: ReleaseConfig,
  ): Record<string, string> | null {
    const c = getComment(this.repo, requestCommentId);
    try {
      const m = c?.metaJson
        ? (JSON.parse(c.metaJson) as { releaseNotes?: Record<string, string> })
        : null;
      if (m?.releaseNotes) return m.releaseNotes;
    } catch {
      /* 아래 기본값 */
    }
    return config.releaseNotes;
  }

  // ───────── 조회·입력 수정(12 9.1·9.2절) ─────────

  /** `GET /projects/{p}/releases/defaults` */
  async defaults(projectRef: string): Promise<{
    deployTarget: 'none' | 'google_play';
    currentVersion: { versionName: string; versionCode: number | null } | null;
    versionName: string | null;
    versionCode: number | null;
    remoteVersionChecked: boolean;
    track: Track | null;
    releaseNotes: Record<string, string> | null;
    buildFiles: { changed: string[]; digest: string };
    openReleaseTicketKey: string | null;
  }> {
    const project = this.core.resolveProject(projectRef);
    if (project.status !== 'active') {
      throw svcError('project_not_active', '활성 프로젝트에서만 릴리즈를 만들 수 있습니다.');
    }
    const eff = loadEffectiveSettings(
      this.repo,
      { dataRoot: this.o.dataRoot, homeDir: this.o.homeDir },
      { projectId: project.id },
    );
    const v = eff.values;
    const type = stackOf(project);
    const rel = String(v['deploy.versionFile'] ?? '') || defaultVersionFile(type) || '';
    let current: { versionName: string; versionCode: number | null } | null = null;
    if (rel) {
      try {
        const r = readVersionText(
          type,
          fs.readFileSync(path.join(project.folderPath, rel), 'utf8'),
        );
        if (r.ok) current = { versionName: r.versionName, versionCode: r.versionCode ?? null };
      } catch {
        current = null;
      }
    }
    const target = (v['deploy.target'] === 'google_play' ? 'google_play' : 'none') as
      'none' | 'google_play';
    const hasCode = type === 'flutter' || type === 'android';
    const branch = String(v['git.defaultBranch'] ?? 'main');
    const digest = await computeBuildFilesDigest(this.o.gitCtx.git, project.folderPath, branch);
    let changed: string[] = [];
    const last = this.lastReleaseTag(project.id);
    if (last) {
      const d = await this.o.gitCtx.git.run(
        project.folderPath,
        ['diff', '--name-only', `${last}..${branch}`],
        { allowFailure: true },
      );
      if (d.code === 0) {
        changed = d.stdout
          .split('\n')
          .map((x) => x.trim())
          .filter((x) => x && BUILD_FILE_RE.test(x));
      }
    }
    const openId = findOpenReleaseTicketId(this.repo, project.id);
    return {
      deployTarget: target,
      currentVersion: current,
      versionName: this.defaultVersionName(project),
      versionCode: hasCode
        ? await this.suggestCode(project, type, String(v['deploy.versionFile'] ?? ''))
        : null,
      // 원격 versionCode 최댓값은 Play 조회 없이는 알 수 없다(10 4.2절).
      remoteVersionChecked: false,
      track:
        target === 'google_play' ? ((v['deploy.track'] as Track | undefined) ?? 'internal') : null,
      releaseNotes: null,
      buildFiles: { changed, digest },
      openReleaseTicketKey: openId ? (getTicket(this.repo, openId)?.key ?? null) : null,
    };
  }

  /** 직전 릴리즈의 태그(빌드 파일 변경 비교 기준). 태그를 만든 릴리즈 중 가장 최근. */
  private lastReleaseTag(projectId: string): string | null {
    const rows = listReleasesByProject(this.repo, projectId).filter(
      (r) => r.tagName && r.tagPushedAt,
    );
    rows.sort((a, b) => b.updatedAt - a.updatedAt);
    return rows[0]?.tagName ?? null;
  }

  /** 9.1절 `Release` DTO */
  releaseView(ticketRef: string): ReleaseDto {
    const ticket = this.core.resolveTicket(ticketRef);
    const rel = ticket.type === 'release' ? getRelease(this.repo, ticket.id) : undefined;
    if (!rel) throw svcError('not_found', '릴리즈 기록이 없습니다.');
    return this.toDto(rel);
  }

  private toDto(rel: ReleaseRow): ReleaseDto {
    const config = parseConfig(rel.configJson);
    const project = getProject(this.repo, rel.projectId);
    let artifact: ReleaseDto['artifact'] = null;
    if (rel.artifactSha256) {
      const file = rel.artifactPath ? this.artifactFile(rel.artifactPath) : null;
      let size = 0;
      let expired = true;
      if (rel.artifactPath && file) {
        try {
          size = fs.statSync(path.join(this.o.dataRoot, rel.artifactPath, file)).size;
          expired = false;
        } catch {
          expired = true;
        }
      }
      artifact = {
        fileName: file ?? path.basename(config.deploy.artifactPath || 'artifact'),
        sizeBytes: size,
        sha256: rel.artifactSha256,
        certSha256: project && this.o.uploadCertSha256 ? this.o.uploadCertSha256(project) : null,
        expired,
      };
    }
    const manualSteps = listReleaseManualSteps(this.repo, rel.ticketId)
      .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
      .map((x) => ({
        id: x.id,
        guideId: x.guideId ?? '',
        instructions: x.instructions,
        verifyHint: x.verifyHint ?? '',
        completedAt: x.completedAt,
        completedBy: x.completedBy,
        createdAt: x.createdAt,
      }));
    return {
      ticketId: rel.ticketId,
      projectId: rel.projectId,
      attemptNo: rel.attemptNo,
      deployTarget: rel.deployTarget,
      track: rel.track,
      versionName: rel.versionName,
      versionCode: rel.versionCode,
      requestedUserFraction: config.userFraction === null ? null : config.userFraction / 100,
      releaseNotes: config.releaseNotes,
      tagName: rel.tagName,
      tagCommitSha: rel.tagCommitSha,
      tagPushedAt: rel.tagPushedAt,
      artifact,
      deployState: rel.deployState,
      userFraction: rel.userFraction,
      rolloutStatus: rel.rolloutStatus,
      verifiedAt: rel.verifiedAt,
      updatedAt: rel.updatedAt,
      manualSteps,
    };
  }

  /** `GET /projects/{p}/releases` */
  listReleases(projectRef: string): ReleaseDto[] {
    const project = this.core.resolveProject(projectRef);
    return listReleasesByProject(this.repo, project.id)
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map((r) => this.toDto(r));
  }

  /** `GET /tickets/{t}/release/artifact`: 보관 사본 경로. 만료됐으면 `410 artifact_expired` */
  artifactDownload(ticketRef: string): { abs: string; fileName: string } {
    const ticket = this.core.resolveTicket(ticketRef);
    const rel = ticket.type === 'release' ? getRelease(this.repo, ticket.id) : undefined;
    if (!rel) throw svcError('not_found', '릴리즈 기록이 없습니다.');
    const file = rel.artifactPath ? this.artifactFile(rel.artifactPath) : null;
    if (!rel.artifactPath || !file)
      throw svcError('artifact_expired', '보관 기간이 지나 산출물이 삭제되었습니다.');
    const abs = path.join(this.o.dataRoot, rel.artifactPath, file);
    if (!fs.existsSync(abs))
      throw svcError('artifact_expired', '보관 기간이 지나 산출물이 삭제되었습니다.');
    return { abs, fileName: file };
  }

  /** `PATCH /tickets/{t}/release`: `open`·`release_rework`·태그 생성 전 `versioning` 실패에서만 */
  patchRelease(
    ticketRef: string,
    patch: {
      versionName?: string;
      versionCode?: number;
      track?: Track;
      userFraction?: number;
      releaseNotes?: Record<string, string>;
    },
  ): ReleaseDto {
    const { ticket } = this.core.writableTicket(ticketRef);
    const rel = ticket.type === 'release' ? getRelease(this.repo, ticket.id) : undefined;
    if (!rel) throw svcError('not_found', '릴리즈 기록이 없습니다.');
    const editable =
      ticket.status === 'open' ||
      (ticket.status === 'versioning' &&
        ticket.waitingFor === 'action' &&
        (ticket.holdReason === 'release_rework' ||
          (ticket.holdReason === 'failed' && !rel.tagName)));
    if (!editable) {
      throw svcError('release_input_locked', '이 단계에서는 릴리즈 입력을 바꿀 수 없습니다.');
    }
    const config = parseConfig(rel.configJson);
    const details: { path: string; message: string }[] = [];
    if (patch.versionName !== undefined) {
      if (!isValidVersionName(patch.versionName)) {
        details.push({ path: 'versionName', message: '예: 1.2.0 (숫자.숫자.숫자)' });
      } else {
        const t = `v${patch.versionName}`;
        const other = findReleaseByTag(this.repo, rel.projectId, t);
        if (other && other.ticketId !== rel.ticketId) {
          throw svcError('tag_exists', `태그 ${t}이(가) 이미 있습니다.`);
        }
        config.versionName = patch.versionName;
      }
    }
    if (patch.versionCode !== undefined) {
      const max = maxVersionCode(this.repo, rel.projectId, rel.ticketId);
      if (max !== null && patch.versionCode <= max) {
        throw svcError(
          'version_code_too_low',
          `versionCode ${patch.versionCode}은(는) 이전 릴리즈의 값 ${max} 이하입니다.`,
        );
      }
      config.versionCode = patch.versionCode;
    }
    if (patch.track !== undefined) config.track = patch.track;
    if (patch.userFraction !== undefined) {
      if (!(patch.userFraction > 0 && patch.userFraction <= 1)) {
        details.push({ path: 'userFraction', message: '0 초과 1 이하여야 합니다.' });
      } else {
        config.userFraction = patch.userFraction * 100;
      }
    }
    if (patch.releaseNotes !== undefined) {
      if (!patch.releaseNotes['ko-KR']?.trim()) {
        details.push({ path: 'releaseNotes.ko-KR', message: 'ko-KR 출시 노트는 필수입니다.' });
      }
      for (const [lang, text] of Object.entries(patch.releaseNotes)) {
        if (text.length < 1 || text.length > NOTE_MAX) {
          details.push({ path: `releaseNotes.${lang}`, message: `1~${NOTE_MAX}자여야 합니다.` });
        }
      }
      config.releaseNotes = patch.releaseNotes;
    }
    if (config.track !== 'production') config.userFraction = null;
    if (details.length > 0)
      throw svcError('validation_failed', '릴리즈 입력이 올바르지 않습니다.', { details });
    const row = this.core.tx((r) =>
      updateRelease(r, ticket.id, {
        configJson: JSON.stringify(config),
        versionName: config.versionName,
        versionCode: config.versionCode,
        track: config.track,
        userFraction: config.userFraction,
      }),
    );
    this.core.bus.publish({
      type: 'release.updated',
      projectId: ticket.projectId,
      ticketId: ticket.id,
      data: {},
    });
    return this.toDto(row as ReleaseRow);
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
