import multipart from '@fastify/multipart';
import type { FastifyInstance } from 'fastify';
import type { Milestone } from '@devserver/shared';
import type { RepoDeps } from '../../db/repos/deps.js';
import type { EventBus } from '../../events/bus.js';
import { DialogService } from '../../workflows/dialog-service.js';
import {
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENTS_PER_TARGET,
} from '../../workflows/attachment-store.js';
import { TicketService } from '../../workflows/ticket-service.js';
import type { ExplainJob } from '../../workflows/dto.js';
import { registerApprovalRoutes } from './approvals.js';
import type { ReleaseFlow } from '../../workflows/release-flow.js';
import { registerReleaseRoutes } from './releases.js';
import { registerAttachmentRoutes } from './attachments.js';
import { registerCommentRoutes } from './comments.js';
import { registerQuestionRoutes } from './questions.js';
import { registerTicketRoutes } from './tickets.js';
import { registerProjectRoutes } from './projects.js';
import { registerSecretRoutes } from './secrets.js';
import { registerSettingsRoutes } from './settings.js';
import type { GhCli, GitCli } from '../../adapters/git/index.js';
import type { LockProbe } from '../../adapters/process/flock.js';
import type { Masker, ServerEnv } from '../../config/index.js';
import { ProjectService } from '../../workflows/project-service.js';
import { SecretService } from '../../workflows/secret-service.js';
import { SettingsService } from '../../workflows/settings-service.js';
import type { AiAdapter } from '../../adapters/ai/claude-adapter.js';
import { OnboardingService } from '../../workflows/onboarding.js';
import { TicketCore } from '../../workflows/ticket-core.js';
import { registerOnboardingRoutes } from './onboarding.js';
import { registerImportRoutes } from './import.js';
import { registerSpecRoutes } from './spec.js';
import { SpecService } from '../../workflows/spec/service.js';
import { SpecEditService } from '../../workflows/spec/edit.js';
import { ImportService } from '../../workflows/import.js';

export interface TicketApiDeps {
  repo: RepoDeps;
  bus: EventBus;
  dataRoot: string;
  clientIpHeader: string;
  milestone?: Milestone;
  /** 되돌리기 티켓의 변경 파일 목록 조회용 */
  git?: GitCli;
  /** 운영 반영 승인 전 업데이트 프로세스 설치 확인(없으면 예외) */
  applyReady?: () => void;
  /** 릴리즈 API(12 9절). 없으면 등록하지 않는다. */
  release?: ReleaseFlow;
  /** 티켓 상세 `queue.blockedBy`를 실제 사유로 채우는 조회(스케줄러) */
  explainJob?: ExplainJob;
}

export interface TicketApi {
  tickets: TicketService;
  dialog: DialogService;
}

/** 12 5~7절 엔드포인트(티켓·코멘트·질문·승인·첨부)를 `/api/v1` 아래에 등록한다. */
export async function registerTicketApi(
  api: FastifyInstance,
  d: TicketApiDeps,
): Promise<TicketApi> {
  await api.register(multipart, {
    limits: {
      fileSize: MAX_ATTACHMENT_BYTES,
      files: MAX_ATTACHMENTS_PER_TARGET,
      fields: 8,
      parts: MAX_ATTACHMENTS_PER_TARGET + 8,
      fieldSize: 1024 * 1024,
    },
  });
  const tickets = new TicketService({
    repo: d.repo,
    bus: d.bus,
    dataRoot: d.dataRoot,
    ...(d.git ? { git: d.git } : {}),
    ...(d.milestone ? { milestone: d.milestone } : {}),
    ...(d.explainJob ? { explainJob: d.explainJob } : {}),
  });
  const dialog = new DialogService(tickets);
  registerTicketRoutes(api, tickets);
  registerCommentRoutes(api, dialog);
  registerQuestionRoutes(api, dialog);
  registerApprovalRoutes(api, dialog, {
    clientIpHeader: d.clientIpHeader,
    applyReady: d.applyReady,
  });
  registerAttachmentRoutes(api, dialog);
  if (d.release) {
    registerReleaseRoutes(api, { repo: d.repo, flow: d.release, clientIpHeader: d.clientIpHeader });
  }
  return { tickets, dialog };
}

/** 프로젝트·설정·비밀정보 API(12 4.1·4.4절)에 필요한 외부 의존 */
export interface ProjectApiOptions {
  homeDir: string;
  git: GitCli;
  gh: GhCli;
  lockProbe: LockProbe;
  /** `SYSTEM_REPO_PATH` */
  systemRepoPath: string;
  /** 실행본 폴더(`~/apps/devserver/`) */
  releaseDir: string;
  env: Partial<ServerEnv>;
  masterKey?: Buffer;
  masker?: Masker;
  /** 외부 수정 5분 주기 감지 간격(ms). 없으면 주기 감지를 켜지 않는다(06 10절). */
  specSyncMs?: number;
  /** `claude_init` 실행기(없으면 3단계는 `503`) */
  ai?: AiAdapter;
}

export interface ProjectApi {
  onboarding: OnboardingService;
  importer: ImportService;
  projects: ProjectService;
  settings: SettingsService;
  secrets: SecretService | null;
  spec: SpecService;
  specEdit: SpecEditService;
}

/** 12 4.1·4.4절 엔드포인트(프로젝트·설정·비밀정보)를 `/api/v1` 아래에 등록한다. */
export function registerProjectApi(
  api: FastifyInstance,
  d: {
    repo: RepoDeps;
    bus: EventBus;
    dataRoot: string;
    clientIpHeader: string;
    options: ProjectApiOptions;
  },
): ProjectApi {
  const o = d.options;
  const ctx = { dataRoot: d.dataRoot, homeDir: o.homeDir };
  const projects = new ProjectService({
    repo: d.repo,
    bus: d.bus,
    dataRoot: d.dataRoot,
    ctx,
    git: o.git,
    gh: o.gh,
    lockProbe: o.lockProbe,
    system: {
      git: o.git,
      lockProbe: o.lockProbe,
      systemRepoPath: o.systemRepoPath,
      releaseDir: o.releaseDir,
    },
  });
  const settings = new SettingsService({ repo: d.repo, bus: d.bus, ctx, git: o.git });
  const secrets = o.masterKey
    ? new SecretService({
        repo: d.repo,
        masterKey: o.masterKey,
        env: o.env,
        ...(o.masker ? { masker: o.masker } : {}),
      })
    : null;
  const core = new TicketCore({ repo: d.repo, bus: d.bus, dataRoot: d.dataRoot });
  const onboarding = new OnboardingService({
    repo: d.repo,
    bus: d.bus,
    dataRoot: d.dataRoot,
    ctx,
    git: o.git,
    gh: o.gh,
    lockProbe: o.lockProbe,
    core,
    projects,
    settings,
    ai: o.ai,
  });
  const importer = new ImportService({
    repo: d.repo,
    bus: d.bus,
    dataRoot: d.dataRoot,
    ctx,
    git: o.git,
    gh: o.gh,
    lockProbe: o.lockProbe,
    core,
    projects,
    settings,
    onboarding,
    installDirs: [o.releaseDir, o.systemRepoPath],
    ai: o.ai,
  });
  registerProjectRoutes(api, projects, { clientIpHeader: d.clientIpHeader });
  registerOnboardingRoutes(api, onboarding, projects, importer, {
    clientIpHeader: d.clientIpHeader,
  });
  registerSettingsRoutes(api, {
    settings,
    projects,
    repo: d.repo,
    clientIpHeader: d.clientIpHeader,
  });
  if (secrets) registerSecretRoutes(api, { secrets, projects, clientIpHeader: d.clientIpHeader });
  registerImportRoutes(api, importer, projects, { clientIpHeader: d.clientIpHeader });
  const spec = new SpecService({ repo: d.repo, git: o.git, projects, ctx });
  const specEdit = new SpecEditService({
    repo: d.repo,
    git: o.git,
    projects,
    spec,
    ctx,
    lockProbe: o.lockProbe,
  });
  if (o.specSyncMs) {
    const stop = specEdit.startPeriodic(o.specSyncMs);
    api.addHook('onClose', async () => stop());
  }
  registerSpecRoutes(api, spec, { edit: specEdit, clientIpHeader: d.clientIpHeader });
  return { projects, settings, secrets, onboarding, importer, spec, specEdit };
}
