import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';
import type { Milestone } from '@devserver/shared';
import { SystemClock, type Clock } from './adapters/host/clock.js';
import { UlidGen, type IdGen } from './adapters/host/id-gen.js';
import { readBuildInfo } from './build-info.js';
import {
  WATCHDOG_INTERVAL_MS,
  createNotifier,
  watchdogIntervalMs,
  type SdNotifier,
} from './adapters/host/sd-notify.js';
import {
  Masker,
  collectServerEnvSecrets,
  loadMasterKey,
  loadEffectiveSettings,
  loadServerEnv,
  type ServerEnv,
} from './config/index.js';
import { openDb, type DbHandle } from './db/client.js';
import { runMigrations } from './db/migrate.js';
import type { SseTimers } from './http/sse/channel.js';
import { EventBus } from './events/bus.js';
import { DbEventStore } from './events/store.js';
import type { SecurityEvent } from './http/auth/service.js';
import { MeetingService } from './workflows/meeting-service.js';
import { TicketService } from './workflows/ticket-service.js';
import { buildApp, type RouteRegistrar } from './http/app.js';
import { createEventLoopLagProbe, createHealthCheck, type LagProbe } from './http/health.js';
import { SystemProcessTable, type ProcessTable } from './adapters/host/process-table.js';
import { ProcNetListeningPorts } from './adapters/host/listening-ports.js';
import { createShutdown, type ProcessSupervisor } from './lifecycle.js';
import { buildProductionStartOptions } from './production-options.js';
import { SandboxGate } from './engine/sandbox-gate.js';
import type { SandboxGateOptions } from './engine/sandbox-gate.js';
import { runSandboxSelfCheck } from './adapters/sandbox/self-check.js';
import { buildSandboxSelfCheckInput } from './adapters/sandbox/self-check-input.js';
import { QueueSupervisor } from './queue/supervisor.js';
import { LinuxResourceProbe } from './resources/probe-linux.js';
import type { ResourceStatusProvider } from './resources/monitor.js';
import type { ExecutorMap } from './engine/job-runner.js';
import { TicketCore } from './workflows/ticket-core.js';
import { ReleaseFlow } from './workflows/release-flow.js';
import { ExecFileToolRunner } from './adapters/deploy/tool-runner.js';
import { GooglePlayClient } from './adapters/deploy/google-play.js';
import {
  ServiceAccountError,
  loadServiceAccount,
  resolveServiceAccountFile,
} from './adapters/deploy/play-credentials.js';
import { IssueFlow } from './workflows/issue-flow.js';
import { SpecFlow } from './workflows/spec/generate.js';
import { PausedWorktrees, ProjectGitMutex } from './engine/git/index.js';
import {
  ENV_BLOCK_SOURCE,
  createQueueBridge,
  createScriptLockHooks,
} from './workflows/queue-bridge.js';
import {
  FlockHolder,
  FlockProbe,
  ScriptLockManager,
  type LockProbe,
} from './engine/script-lock.js';
import { SystemSpawner } from './adapters/process/spawn.js';
import { ExecGitBundler, type GitBundler } from './adapters/process/git-bundle.js';
import { BackupService } from './backup/index.js';
import { listProjects } from './db/repos/projects.js';
import {
  createNotification,
  deleteServerState,
  getServerState,
  setServerState,
} from './db/repos/index.js';
import os from 'node:os';
import type { AiAdapter } from './adapters/ai/claude-adapter.js';
import { SystemGhCli, SystemGitCli, type GhCli, type GitCli } from './adapters/git/index.js';
import { ensureSystemProject } from './engine/system-project.js';
import { SystemDiskProbe, type DiskProbe } from './adapters/host/disk-probe.js';
import { SystemDeleter, type Deleter } from './adapters/host/delete.js';
import {
  NoRootdClient,
  SocketRootdClient,
  type RootdClient,
} from './adapters/host/rootd-client.js';
import { CleanupRunner } from './cleanup/runner.js';
import {
  HttpSlackSender,
  WebPushSender,
  type PushSender,
  type SlackSender,
} from './adapters/notify/index.js';
import { NotificationService, notifySettingsReader } from './notify/index.js';
import { recoverCleanup } from './cleanup/recovery.js';
import { ProcOpenPaths, type OpenPathsProbe } from './cleanup/proc-open.js';
import type { CleanupEnv } from './cleanup/types.js';
import { SystemToolProbe, type ToolProbe } from './adapters/host/tool-probe.js';
import { LogMaintenance } from './logs/index.js';
import { SelfHealRuntime } from './selfheal/runtime.js';
import { SelfHealService } from './selfheal/ticket-factory.js';
import { ApplyService, type ApplyChecks, type UpdaterState } from './selfheal/apply-service.js';
import { makeChecksRunner } from './selfheal/apply-checks.js';
import {
  createAccessLogger,
  createClientErrorLogger,
  createServerLogger,
  ensurePrivateDir,
} from './logging/index.js';

// 02 8.3절 기동 순서: 설정 → DB 마이그레이션 → 복구 → 서버 listen(127.0.0.1) → READY=1 → 배정 시작.
// 종료(SIGTERM·SIGINT)는 lifecycle.ts의 순서를 따른다.

export const BIND_HOST = '127.0.0.1';
const APP_VERSION = '0.0.0';

// `apps/server/{src,dist}/main.*` → `apps/web/dist`
const DEFAULT_WEB_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../web/dist',
);

export interface StartOptions {
  env: ServerEnv;
  /** 시험은 0(임의 포트). 기본은 `env.PORT` */
  port?: number;
  clock?: Clock;
  ids?: IdGen;
  notifier?: SdNotifier;
  /** 지정하지 않으면 `QueueSupervisor`(큐·스케줄러·기동 복구)를 쓴다. */
  supervisor?: ProcessSupervisor;
  /** 자원 표본 읽기(19 5절). 시험은 가짜 값을 넣는다. 기본은 `/proc`·`statfs` */
  resourceProbe?: Pick<LinuxResourceProbe, 'read'>;
  /** 작업 종류별 실행기(Step 16~). 없는 종류는 배정하지 않는다. */
  executors?: ExecutorMap;
  processTable?: ProcessTable;
  routes?: RouteRegistrar;
  /** 빌드된 웹 폴더(기본: 저장소의 `apps/web/dist`, `index.html`이 있을 때만 제공) */
  webRoot?: string;
  /** 있으면 인증 계층을 켠다(운영은 `master.key`를 읽어 항상 넘긴다) */
  masterKey?: Buffer;
  onSecurityEvent?: (e: SecurityEvent) => void;
  lag?: LagProbe;
  /** 시험용: 파일 대신 메모리 DB */
  dbFile?: string;
  /** 종료 시 SIGTERM→SIGKILL 대기(ms). 기본 20초 */
  graceMs?: number;
  /** 시험용 watchdog 간격 강제 지정(ms) */
  watchdogMs?: number | null;
  /** 티켓 유형 게이트에 쓰는 마일스톤(기본 `CURRENT_MILESTONE`) */
  milestone?: Milestone;
  /** SSE heartbeat·로그 폴링 타이머(시험용 교체) */
  sseTimers?: SseTimers;
  /** 프로젝트 API의 외부 의존(시험용 교체). 기본은 실제 `git`·`gh`·`flock` */
  git?: GitCli;
  gh?: GhCli;
  lockProbe?: LockProbe;
  homeDir?: string;
  /** 실행본 폴더(기본 `<홈>/apps/devserver`) */
  releaseDir?: string;
  /** 디스크 정리(20절). 시험은 임시 루트의 가짜 환경을 넣고, 자동 회차 타이머는 운영(`main`)만 켠다 */
  cleanup?: {
    autoStart?: boolean;
    env?: Partial<CleanupEnv>;
    disk?: DiskProbe;
    deleter?: Deleter;
    rootd?: RootdClient;
    openPaths?: OpenPathsProbe;
  };
  /** 알림(04 11절). 시험은 가짜 푸시·Slack 발송기를 넣고, 주기 처리는 운영(`main`)만 켠다 */
  notify?: { push?: PushSender; slack?: SlackSender; autoStart?: boolean };
  /** 자가 장애 주기 작업(상태 점검·재알림) 자동 시작 */
  selfHeal?: { autoStart?: boolean };
  /** 운영 반영(21 7·8절): AA-8 시험 실행기·실행 중 commit·업데이트 프로세스 설치 위치(시험용 교체) */
  apply?: {
    checks?: ApplyChecks;
    commit?: string | null;
    installDir?: string;
    /** 5초 주기 처리 자동 시작(운영만) */
    autoStart?: boolean;
  };
  /** `ai`가 있을 때 기동 시 샌드박스 자가 점검 게이트(11 SEC-22). `false`면 끄고, `check`는 시험용 대체 */
  sandboxGate?: false | { check?: SandboxGateOptions['check']; intervalMs?: number };
  /** 시스템 상태의 도구 점검(시험용 교체). 기본은 실제 `--version` 실행 */
  tools?: ToolProbe;
  /** 로그 로테이션·보존 작업. 주기 실행은 운영(`main`)만 켠다 */
  logs?: { autoStart?: boolean };
  /** DB 6시간·매일 백업(14 7.1절). 주기 실행은 운영(`main`)만 켠다 */
  backup?: { autoStart?: boolean; bundler?: GitBundler };
  /** 온보딩 `claude_init` 실행기. 샌드박스 연결 전에는 운영 기본값이 없다(3단계는 503, 건너뛰기 가능) */
  ai?: AiAdapter;
  /** AI 어댑터를 만들지 못한 사유(예: `claude.env` 권한). 있으면 기동은 하되 `ai_blocked`(source `config`)를 켠다 */
  aiConfigError?: string;
}

export interface RunningServer {
  app: FastifyInstance;
  port: number;
  url: string;
  bus: EventBus;
  db: DbHandle;
  stop(reason?: string): Promise<void>;
  cleanup: CleanupRunner;
  notifications: NotificationService;
  logMaintenance: LogMaintenance;
  backup: BackupService;
  selfHeal: { service: SelfHealService; runtime: SelfHealRuntime; apply: ApplyService };
}

export async function startServer(o: StartOptions): Promise<RunningServer> {
  const clock = o.clock ?? new SystemClock();
  const ids = o.ids ?? new UlidGen(clock);
  const notifier = o.notifier ?? createNotifier();
  const lag = o.lag ?? createEventLoopLagProbe();
  const { env } = o;
  const homeDir = o.homeDir ?? os.homedir();
  const releaseDir = o.releaseDir ?? path.join(homeDir, 'apps', 'devserver');
  const git = o.git ?? new SystemGitCli();
  const gh = o.gh ?? new SystemGhCli();
  const lockProbe = o.lockProbe ?? new FlockProbe();

  const bootId = ids.next();
  const masker = new Masker(collectServerEnvSecrets(env));
  const logOpts = {
    dataRoot: env.DATA_ROOT,
    level: env.LOG_LEVEL,
    clock,
    masker,
    appVersion: APP_VERSION,
    bootId,
    stdout: process.stdout,
  };
  ensurePrivateDir(env.DATA_ROOT, path.dirname(env.DATA_ROOT));
  const serverLog = createServerLogger(logOpts);
  const accessLog = createAccessLogger(logOpts);
  const clientErrorLog = createClientErrorLogger(logOpts);
  const log = serverLog.module('http');
  const buildInfo = readBuildInfo();
  log.info('server.starting', '서버를 시작합니다.', {
    buildCommit: buildInfo.commit,
    builtAt: buildInfo.builtAt,
  });

  const dbFile = o.dbFile ?? path.join(env.DATA_ROOT, 'db', 'devserver.sqlite');
  const db = openDb({ file: dbFile });
  let bus: EventBus;
  let supervisor: ProcessSupervisor;
  let resourceProvider: ResourceStatusProvider | null = null;
  let cleanupRunner: CleanupRunner;
  let notifications: NotificationService;
  let releaseApi: ReleaseFlow | null = null;
  let unattachNotify: () => void = () => undefined;
  try {
    await runMigrations(db, {
      beforeApply: ({ pending }) => backupBeforeMigrate(db, env.DATA_ROOT, clock, pending),
    });
    // 이벤트 저장소는 마이그레이션이 만든 `events` 테이블을 읽으므로 그 뒤에 만든다.
    bus = new EventBus({
      now: () => clock.now(),
      store: new DbEventStore({ db: db.db }),
      onListenerError: (err, event) =>
        log.error('events.listener_failed', '이벤트 리스너 오류', { err, type: event.type }),
    });
    const repo = { db: db.db, clock, ids };
    // 10절: 릴리즈의 버전 반영·빌드·최종 시험(자동 단계라 `claude`를 쓰지 않는다).
    const makeReleaseFlow = (core: TicketCore, spawner: SystemSpawner): ReleaseFlow =>
      new ReleaseFlow({
        core,
        gitCtx: { git, mutex: new ProjectGitMutex(), paused: new PausedWorktrees(), repo },
        spawner,
        tools: new ExecFileToolRunner(),
        dataRoot: env.DATA_ROOT,
        homeDir,
        log: serverLog.module('workflows'),
        bundletoolJar: env.BUNDLETOOL_JAR ?? null,
        baseEnv: process.env,
        // 9.3절: 서비스 계정 키는 서버 프로세스 안에서만 읽는다(`~/.config/devserver/` 아래만 허용).
        play: (project, onCall) => {
          const file = resolveServiceAccountFile({
            homeDir,
            slug: project.slug,
            envFile: env.PLAY_SERVICE_ACCOUNT_FILE,
          });
          if (!file) {
            throw new ServiceAccountError(
              'missing',
              'Play 서비스 계정 키가 설정되지 않았습니다(9.4절).',
            );
          }
          const packageName = String(
            loadEffectiveSettings(
              repo,
              { dataRoot: env.DATA_ROOT, homeDir },
              { projectId: project.id },
            ).values['deploy.packageName'] ?? '',
          );
          return new GooglePlayClient({
            serviceAccount: loadServiceAccount(file, homeDir),
            packageName,
            onCall,
          });
        },
      });
    const cleanupDeleter = o.cleanup?.deleter ?? new SystemDeleter();
    // 20 7.3절: 정리 중 종료됐다면 `.devserver-del-*`를 마저 지우고 남은 잠금을 푼다(작업 배정 전에).
    await recoverCleanup(repo, cleanupDeleter, serverLog.module('cleanup'));
    if (o.supervisor) {
      supervisor = o.supervisor;
      // 작업 큐를 주입한 경우에도 릴리즈 조회·출시 관리 API(12 9절)는 켠다.
      releaseApi = makeReleaseFlow(
        new TicketCore({
          repo,
          bus,
          dataRoot: env.DATA_ROOT,
          ...(o.milestone ? { milestone: o.milestone } : {}),
        }),
        new SystemSpawner(o.processTable ?? new SystemProcessTable()),
      );
    } else {
      const queueLog = serverLog.module('queue');
      const core = new TicketCore({
        repo,
        bus,
        dataRoot: env.DATA_ROOT,
        ...(o.milestone ? { milestone: o.milestone } : {}),
      });
      const bridge = createQueueBridge(core, queueLog);
      const procs = o.processTable ?? new SystemProcessTable();
      const scriptLocks = new ScriptLockManager({
        probe: new FlockProbe(),
        holder: new FlockHolder(new SystemSpawner(procs)),
        onError: (err, info) =>
          queueLog.warn('queue.script_lock_failed', '스크립트 락 처리 오류', { err, ...info }),
      });
      const spawner = new SystemSpawner(procs);
      // 05 5절: AI 실행기가 주입되면 이슈 흐름(분석→계획→하위 티켓→구현→머지)의 실행기·전이 훅을 켠다.
      const flow = o.ai
        ? new IssueFlow({
            core,
            ai: o.ai,
            gitCtx: { git, mutex: new ProjectGitMutex(), paused: new PausedWorktrees(), repo },
            gh,
            spawner,
            dataRoot: env.DATA_ROOT,
            homeDir,
            log: serverLog.module('workflows'),
            limits: () => (supervisor as QueueSupervisor).limitCoordinator,
          })
        : null;
      // 06 5절: spec 생성 4단계(문서 계획→문서별 작성→충돌 검사→최적화)와 승인 요청 생성.
      const specFlow = o.ai
        ? new SpecFlow({
            core,
            ai: o.ai,
            gitCtx: { git, mutex: new ProjectGitMutex(), paused: new PausedWorktrees(), repo },
            spawner,
            dataRoot: env.DATA_ROOT,
            homeDir,
            log: serverLog.module('workflows'),
            limits: () => (supervisor as QueueSupervisor).limitCoordinator,
          })
        : null;
      const releaseFlow = makeReleaseFlow(core, spawner);
      releaseApi = releaseFlow;
      const issueHooks = flow?.hooks();
      const specHooks = specFlow?.hooks();
      const releaseHooks = releaseFlow.hooks();
      const flowHooks =
        issueHooks && specHooks
          ? {
              onJobEnded: (...a: Parameters<NonNullable<typeof issueHooks.onJobEnded>>) => {
                if (releaseFlow.ownsJob(a[0])) releaseHooks.onJobEnded?.(...a);
                else (SpecFlow.owns(a[0].kind) ? specHooks : issueHooks).onJobEnded?.(...a);
              },
            }
          : {
              onJobEnded: (...a: Parameters<NonNullable<typeof releaseHooks.onJobEnded>>) => {
                if (releaseFlow.ownsJob(a[0])) releaseHooks.onJobEnded?.(...a);
              },
            };
      // `merge` 작업 종류는 일반 티켓과 같이 쓰므로 릴리즈 티켓만 `ReleaseFlow`로 보낸다(10 7.2절).
      const issueMerge = flow?.executors().merge;
      const mergeExecutor: ExecutorMap = {
        merge: {
          execute: (ctx) =>
            releaseFlow.isReleaseTicket(ctx.job.ticketId) || !issueMerge
              ? releaseFlow.mergeExecutor().execute(ctx)
              : issueMerge.execute(ctx),
        },
      };
      supervisor = new QueueSupervisor({
        repo,
        onShutdown: () => scriptLocks.releaseAll(),
        listeningPorts: new ProcNetListeningPorts(),
        schedulerHooks: createScriptLockHooks(core, repo, scriptLocks, queueLog),
        resources: {
          probe: o.resourceProbe ?? new LinuxResourceProbe(),
          dataRoot: env.DATA_ROOT,
          hooks: bridge.monitorHooks,
        },
        clock,
        log: queueLog,
        procs,
        bus,
        executors: {
          ...flow?.executors(),
          ...specFlow?.executors(),
          ...releaseFlow.executors(),
          ...mergeExecutor,
          ...o.executors,
        },
        runnerHooks: { ...bridge.runnerHooks, ...flowHooks },
        recoveryHooks: bridge.recoveryHooks,
        graceMs: o.graceMs,
      });
      resourceProvider = (supervisor as QueueSupervisor).resourceProvider;
      // 어떤 종류의 작업을 실행할 수 있는지 기동 때 한 번 남긴다(`analyze` 실행기 없음 = 대기열 멈춤의 흔한 원인).
      const kinds = (supervisor as QueueSupervisor).executorKinds();
      queueLog.info('queue.executors_ready', '작업 실행기가 등록되었습니다.', { kinds });
      if (!kinds.includes('analyze')) {
        queueLog.warn(
          'queue.executors_missing',
          'analyze 실행기가 없어 분석 작업이 배정되지 않습니다(AI 어댑터 미주입).',
          { kinds },
        );
      }
    }
    await supervisor.recover();
    const cleanupEnv: CleanupEnv = {
      homeDir,
      dataRoot: env.DATA_ROOT,
      releaseDir,
      tmpDirs: ['/tmp', '/var/tmp'],
      toolDirs: [],
      hostRoots: ['/var', '/opt', '/usr/share'],
      mountinfoPath: '/proc/self/mountinfo',
      procRoot: '/proc',
      reserveBytes: 200_000_000,
      ...o.cleanup?.env,
    };
    cleanupRunner = new CleanupRunner({
      repo,
      bus,
      clock,
      log: serverLog.module('cleanup'),
      env: cleanupEnv,
      git,
      disk: o.cleanup?.disk ?? new SystemDiskProbe(),
      deleter: cleanupDeleter,
      rootd: o.cleanup?.rootd ?? (o.masterKey ? new SocketRootdClient() : new NoRootdClient()),
      lockProbe,
      openPaths: o.cleanup?.openPaths ?? new ProcOpenPaths(cleanupEnv.procRoot),
    });
    const push =
      o.notify?.push ??
      new WebPushSender({
        publicKey: env.VAPID_PUBLIC_KEY,
        privateKey: env.VAPID_PRIVATE_KEY,
        subject: env.VAPID_SUBJECT,
      });
    const slack =
      o.notify?.slack ??
      new HttpSlackSender({
        ...(env.SLACK_BOT_TOKEN ? { botToken: env.SLACK_BOT_TOKEN } : {}),
        ...(env.SLACK_CHANNEL ? { channel: env.SLACK_CHANNEL } : {}),
        ...(env.SLACK_WEBHOOK_URL ? { webhookUrl: env.SLACK_WEBHOOK_URL } : {}),
      });
    notifications = new NotificationService({
      repo,
      bus,
      clock,
      log: serverLog.module('workflows'),
      publicOrigin: env.PUBLIC_ORIGIN,
      push,
      slack,
      masker,
      settings: notifySettingsReader(repo, { dataRoot: env.DATA_ROOT, homeDir }),
    });
    unattachNotify = notifications.attach();
    // 03 8.1절: 기본(시스템) 프로젝트 자동 등록. 대상 폴더에는 아무것도 쓰지 않는다.
    await ensureSystemProject({
      repo,
      git,
      lockProbe,
      systemRepoPath: env.SYSTEM_REPO_PATH,
      releaseDir,
    });
  } catch (err) {
    log.fatal('server.start_failed', '기동 중 오류로 중단합니다.', { err });
    db.close();
    serverLog.close();
    accessLog.close();
    clientErrorLog.close();
    lag.stop();
    throw err;
  }

  const logMaintenance = new LogMaintenance({
    repo: { db: db.db, clock, ids },
    dataRoot: env.DATA_ROOT,
    clock,
    log: serverLog.module('workflows'),
  });
  const diskProbe = o.cleanup?.disk ?? new SystemDiskProbe();
  const repoDeps = { db: db.db, clock, ids };
  const backupSetting = (key: 'backup.dir' | 'backup.externalDir'): string | null => {
    const v = loadEffectiveSettings(repoDeps, { dataRoot: env.DATA_ROOT, homeDir }).values[key];
    return typeof v === 'string' && v !== '' ? v : null;
  };
  const backup = new BackupService({
    repo: repoDeps,
    sqlite: db.sqlite,
    clock,
    dataRoot: env.DATA_ROOT,
    backupDir: () => backupSetting('backup.dir') ?? path.join(env.DATA_ROOT, 'backups'),
    externalDir: () => backupSetting('backup.externalDir'),
    serverVersion: APP_VERSION,
    migrationCount: () =>
      (db.sqlite.prepare('SELECT count(*) AS n FROM __drizzle_migrations').get() as { n: number })
        .n,
    projects: () => listProjects(repoDeps).map((p) => ({ slug: p.slug, path: p.folderPath })),
    bundler: o.backup?.bundler ?? new ExecGitBundler(),
    log: { warn: (m) => serverLog.module('workflows').warn('backup.failed', m) },
  });
  const health = createHealthCheck({ sqlite: db.sqlite, lag });
  // 21절: 자가 장애 감지·티켓 생성. `claude`를 호출하지 않는다.
  let applyRef: ApplyService | null = null;
  const runningVersion = (): { tag: string; commit: string | null } => ({
    tag: APP_VERSION,
    commit: o.apply?.commit !== undefined ? o.apply.commit : (process.env.DEVSERVER_COMMIT ?? null),
  });
  const selfHealService = new SelfHealService({
    repo: repoDeps,
    bus,
    core: new TicketCore({ repo: repoDeps, bus, dataRoot: env.DATA_ROOT }),
    masker,
    log: serverLog.module('workflows'),
    notify: notifications,
    version: runningVersion,
    onHandled: (res) => applyRef?.observeIncident(res),
  });
  const selfHealRuntime = new SelfHealRuntime({
    repo: repoDeps,
    service: selfHealService,
    bootId,
    health: () => health(),
  });
  const updaterDir = o.apply?.installDir ?? '/usr/local/lib/devserver-updater';
  const applyService = new ApplyService({
    repo: repoDeps,
    bus,
    core: new TicketCore({ repo: repoDeps, bus, dataRoot: env.DATA_ROOT }),
    masker,
    log: serverLog.module('workflows'),
    notify: notifications,
    service: selfHealService,
    dataRoot: env.DATA_ROOT,
    git,
    checks:
      o.apply?.checks ??
      makeChecksRunner({
        git,
        spawner: new SystemSpawner(o.processTable ?? new SystemProcessTable()),
        dataRoot: env.DATA_ROOT,
      }),
    version: runningVersion,
    updater: (): UpdaterState => applyRef?.updaterState(updaterDir) ?? 'not_installed',
  });
  applyRef = applyService;
  // 미팅룸(23): AI 실행기가 있을 때만 켠다. 확정 시 티켓은 기존 TicketService로 만든다.
  const meetingService = o.ai
    ? new MeetingService({
        repo: { db: db.db, clock, ids },
        bus,
        ai: o.ai,
        clock,
        log: serverLog.module('workflows'),
        logsRoot: path.join(env.DATA_ROOT, 'logs'),
        masker,
        tickets: new TicketService({
          repo: { db: db.db, clock, ids },
          bus,
          dataRoot: env.DATA_ROOT,
          ...(o.milestone ? { milestone: o.milestone } : {}),
        }),
      })
    : null;
  const app = buildApp(
    {
      repo: { db: db.db, clock, ids },
      clock,
      ids,
      bus,
      log,
      access: accessLog,
      health,
      publicOrigin: env.PUBLIC_ORIGIN,
      clientIpHeader: env.CLIENT_IP_HEADER,
      dataRoot: env.DATA_ROOT,
      ...(releaseApi ? { release: releaseApi } : {}),
      ...(meetingService ? { meeting: meetingService } : {}),
      ...(supervisor instanceof QueueSupervisor
        ? { explainJob: (id: string) => (supervisor as QueueSupervisor).explainJob(id) }
        : {}),
      ...(resourceProvider ? { resources: resourceProvider } : {}),
      cleanup: cleanupRunner,
      selfHeal: {
        service: selfHealService,
        runtime: selfHealRuntime,
        version: runningVersion,
        updater: () => applyService.updaterState(updaterDir),
        currentUpdate: () => applyService.current(),
        assertApplyReady: () => applyService.assertReady(),
        apply: applyService,
      },
      notifications: { vapidPublicKey: env.VAPID_PUBLIC_KEY },
      masker,
      webRoot: o.webRoot ?? DEFAULT_WEB_ROOT,
      ops: {
        serverLog,
        // DET-6: 같은 화면 예외 지문이 10분에 3건 이상이면 자가 장애로 본다(21 3.1절).
        clientErrors: {
          log: (e) => {
            clientErrorLog.log(e);
            try {
              const r = e as { clientMessage?: unknown; stack?: unknown; route?: unknown };
              selfHealRuntime.onClientError({
                message: String(r.clientMessage ?? ''),
                stack: typeof r.stack === 'string' ? r.stack : undefined,
                route: typeof r.route === 'string' ? r.route : undefined,
              });
            } catch {
              /* 감지기 오류는 보고 접수에 영향을 주지 않는다 */
            }
          },
        },
        appVersion: APP_VERSION,
        system: {
          disk: diskProbe,
          tools: o.tools ?? new SystemToolProbe(),
          logs: logMaintenance,
          backup,
          version: { tag: APP_VERSION, commit: null },
          slackConfigured: Boolean(
            (env.SLACK_BOT_TOKEN && env.SLACK_CHANNEL) || env.SLACK_WEBHOOK_URL,
          ),
          helpers: async () => ({
            rootd: await cleanupRunner.rootdStatus(),
            updater: applyService.updaterState(updaterDir),
            monitor: fs.existsSync(path.join(updaterDir, 'monitor.js')) ? 'ok' : 'not_installed',
          }),
          applying: () => applyService.current() !== null,
          onDispatchChanged: () => (supervisor as QueueSupervisor).scheduler?.trigger(),
        },
      },
      projectApi: {
        homeDir,
        git,
        gh,
        lockProbe,
        systemRepoPath: env.SYSTEM_REPO_PATH,
        releaseDir,
        env,
        specSyncMs: 5 * 60_000,
        ...(o.ai ? { ai: o.ai } : {}),
      },
      ...(o.sseTimers ? { sseTimers: o.sseTimers } : {}),
      ...(o.milestone ? { milestone: o.milestone } : {}),
      auth: o.masterKey
        ? {
            masterKey: o.masterKey,
            sessionSecret: Buffer.from(env.SESSION_SECRET, 'base64'),
            notify: o.onSecurityEvent,
          }
        : undefined,
    },
    o.routes,
  );
  await app.listen({ host: BIND_HOST, port: o.port ?? env.PORT });
  const addr = app.server.address();
  const port = typeof addr === 'object' && addr ? addr.port : (o.port ?? env.PORT);

  // watchdog: 건강할 때만 통지한다(막히면 통지가 끊겨 systemd가 재시작).
  const wdMs = o.watchdogMs === undefined ? watchdogIntervalMs() : o.watchdogMs;
  let wdTimer: { cancel(): void } | null = null;
  const wdTick = (): void => {
    if (health().ok) void notifier.notify('WATCHDOG=1');
    wdTimer = clock.setTimer(wdTick, wdMs ?? WATCHDOG_INTERVAL_MS);
  };
  if (wdMs !== null) wdTimer = clock.setTimer(wdTick, wdMs);

  await notifier.notify('READY=1', `STATUS=listening on ${BIND_HOST}:${port}`);
  // 기동 때 `claude.env`를 다시 읽었으므로 이전 실행의 설정·실행 환경 오류 차단은 푼다(아직 문제면 아래·다음 run에서 다시 켜진다).
  // 샌드박스 차단은 게이트가 곧 다시 점검해 스스로 정리한다.
  const prevBlock = getServerState<{ source?: string }>(repoDeps, 'ai_blocked')?.value;
  if (prevBlock?.source === 'config' || prevBlock?.source === ENV_BLOCK_SOURCE) {
    deleteServerState(repoDeps, 'ai_blocked');
  }
  if (o.aiConfigError) {
    const reason = o.aiConfigError;
    serverLog
      .module('workflows')
      .warn('ai.config_blocked', 'AI 작업 배정을 멈췄습니다: 설정 오류', {
        reason,
      });
    setServerState(repoDeps, 'ai_blocked', {
      blocked: true,
      source: 'config',
      reason,
      at: clock.now(),
    });
    createNotification(repoDeps, {
      event: 'action_required',
      title: `AI 작업을 멈췄습니다: ${reason}`,
      dedupeKey: `system:ai_config_blocked:${new Date(clock.now()).toISOString().slice(0, 10)}`,
    });
  }
  let sandboxGate: SandboxGate | null = null;
  if (o.ai && o.sandboxGate !== false) {
    const gateOpts = o.sandboxGate ?? {};
    const gateLog = serverLog.module('workflows');
    let pendingCleanup: (() => void) | null = null;
    sandboxGate = new SandboxGate({
      repo: repoDeps,
      clock,
      buildCheck: () => {
        const built = buildSandboxSelfCheckInput({
          dataRoot: env.DATA_ROOT,
          homeDir,
          tmpRoot: path.join(env.DATA_ROOT, 'tmp'),
        });
        pendingCleanup = built.cleanup;
        return built.input;
      },
      // 점검이 끝나면(예외 포함) 점검용 임시 폴더를 지운다.
      check: async (input) => {
        try {
          return await (gateOpts.check ?? runSandboxSelfCheck)(input);
        } finally {
          pendingCleanup?.();
          pendingCleanup = null;
        }
      },
      ...(gateOpts.intervalMs !== undefined ? { intervalMs: gateOpts.intervalMs } : {}),
      onBlocked: (reason) => {
        gateLog.warn('sandbox.blocked', 'AI 작업 배정을 멈췄습니다: 샌드박스 자가 점검 실패', {
          reason,
        });
        createNotification(repoDeps, {
          event: 'action_required',
          title: `AI 작업을 멈췄습니다: ${reason}`,
          dedupeKey: `system:sandbox_blocked:${new Date(clock.now()).toISOString().slice(0, 10)}`,
        });
      },
      onCleared: () =>
        gateLog.info('sandbox.cleared', '샌드박스 자가 점검 통과: AI 작업 배정을 재개합니다.'),
    });
    await sandboxGate.start();
  }
  supervisor.startAssigning();
  if (o.cleanup?.autoStart) cleanupRunner.start();
  if (o.notify?.autoStart) notifications.start();
  if (o.logs?.autoStart) logMaintenance.start();
  if (o.backup?.autoStart) backup.start();
  // 직전 실행의 크래시(DET-2)·재시작 반복(DET-3)은 기동 시각을 감지 시각으로 본다(21 4.1절).
  selfHealRuntime.onBoot();
  applyService.recoverOnBoot();
  if (o.selfHeal?.autoStart) selfHealRuntime.start();
  let applyTimer: NodeJS.Timeout | null = null;
  if (o.apply?.autoStart) {
    applyTimer = setInterval(() => void applyService.tick(), 5_000);
    applyTimer.unref();
  }
  log.info('server.started', '서버가 요청을 받기 시작했습니다.', { port });

  const shutdown = createShutdown({
    supervisor,
    clock,
    log,
    graceMs: o.graceMs,
    steps: {
      beforeStop: () => notifier.notify('STOPPING=1'),
      closeResources: async () => {
        wdTimer?.cancel();
        sandboxGate?.stop();
        selfHealRuntime.stop();
        if (applyTimer) clearInterval(applyTimer);
        await cleanupRunner.stop();
        await logMaintenance.stop();
        await backup.stop();
        unattachNotify();
        await notifications.stop();
        await app.close();
        db.close();
        lag.stop();
        serverLog.close();
        accessLog.close();
        clientErrorLog.close();
      },
    },
  });

  return {
    app,
    port,
    url: `http://${BIND_HOST}:${port}`,
    bus,
    db,
    cleanup: cleanupRunner,
    notifications,
    logMaintenance,
    backup,
    selfHeal: { service: selfHealService, runtime: selfHealRuntime, apply: applyService },
    stop: (r = 'stop') => shutdown(r),
  };
}

/** 마이그레이션 적용 전 DB를 `<dataRoot>/backups/`에 online backup으로 보관한다(07 5절). */
async function backupBeforeMigrate(
  db: DbHandle,
  dataRoot: string,
  clock: Clock,
  pending: string[],
): Promise<void> {
  // 새 DB(적용된 것이 하나도 없음)는 백업할 내용이 없다.
  const hasData = db.sqlite
    .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='__drizzle_migrations'")
    .get();
  if (!hasData) return;
  const dir = path.join(dataRoot, 'backups');
  ensurePrivateDir(dir, dataRoot);
  const file = path.join(dir, `pre-migrate-${clock.now()}-${pending.length}.sqlite`);
  await db.sqlite.backup(file);
  fs.chmodSync(file, 0o600);
}

export function wireSignals(server: RunningServer, proc: NodeJS.Process = process): void {
  for (const sig of ['SIGTERM', 'SIGINT'] as const) {
    proc.once(sig, () => {
      void server.stop(sig).then(() => proc.exit(0));
    });
  }
}

/** 실행 진입점: `server.env`를 읽어 서버를 띄운다. 설정 오류는 코드 1로 끝난다. */
export async function main(): Promise<void> {
  if (process.argv.includes('--smoke')) {
    const { runSmoke } = await import('./smoke.js');
    process.exit(await runSmoke(process.env, (l) => process.stdout.write(`${l}\n`)));
  }
  let env: ServerEnv;
  try {
    env = loadServerEnv();
  } catch (e) {
    process.stderr.write(`설정 오류: ${(e as Error).message}\n`);
    process.exit(1);
  }
  try {
    wireSignals(
      await startServer({
        env,
        ...buildProductionStartOptions(env),
        masterKey: loadMasterKey(),
        cleanup: { autoStart: true },
        notify: { autoStart: true },
        selfHeal: { autoStart: true },
        apply: { autoStart: true },
        logs: { autoStart: true },
        backup: { autoStart: true },
      }),
    );
  } catch (e) {
    process.stderr.write(`기동 실패: ${(e as Error).message}\n`);
    process.exit(1);
  }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void main();
}
