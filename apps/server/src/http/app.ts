import Fastify, { type FastifyInstance } from 'fastify';
import type { Milestone } from '@devserver/shared';
import type { Clock } from '../adapters/host/clock.js';
import type { IdGen } from '../adapters/host/id-gen.js';
import type { RepoDeps } from '../db/repos/deps.js';
import type { EventBus } from '../events/bus.js';
import { runWithLogContext, type AccessLogger, type ModuleLogger } from '../logging/index.js';
import { ApiError, notFound, sendApiError, toApiError } from './errors.js';
import type { HealthCheck } from './health.js';
import { registerAuth } from './auth/plugin.js';
import { AuthService, type AuthOptions } from './auth/service.js';
import { registerIdempotency } from './idempotency.js';
import type { ReleaseFlow } from '../workflows/release-flow.js';
import { registerProjectApi, registerTicketApi, type ProjectApiOptions } from './routes/index.js';
import type { ExplainJob } from '../workflows/dto.js';
import { registerSystemResourcesRoute } from './routes/system-resources.js';
import { registerCleanupRoutes } from './routes/cleanup.js';
import { registerIncidentRoutes, type IncidentRouteDeps } from './routes/incidents.js';
import type { SelfHealRuntime } from '../selfheal/runtime.js';
import type { SelfHealService } from '../selfheal/ticket-factory.js';
import { registerMeetingRoutes } from './routes/meeting.js';
import type { MeetingService } from '../workflows/meeting-service.js';
import { registerNotificationRoutes } from './routes/notifications.js';
import { registerRunRoutes } from './routes/runs.js';
import { registerLogRoutes } from './routes/logs.js';
import { registerDashboardRoutes } from './routes/dashboard.js';
import { registerSystemRoutes, type SystemRouteDeps } from './routes/system.js';
import type { ClientErrorLogger, ServerLogger } from '../logging/index.js';
import type { CleanupRunner } from '../cleanup/runner.js';
import type { ResourceStatusProvider } from '../resources/monitor.js';
import { registerLastEventIdHeader, registerSse } from './sse/index.js';
import type { SseTimers } from './sse/channel.js';
import type { Masker } from '../config/secrets/index.js';
import { resolveWebAssets, serveWeb } from './static-web.js';
import { applySecurityHeaders } from './security/headers.js';
import {
  assertHostAllowed,
  assertOriginAllowed,
  clientIp,
  policyFromPublicOrigin,
  type HostOriginPolicy,
} from './security/origin.js';

// 02 6.2절: http 계층. 12 1절 공통 규칙(요청 ID·오류 형식·보안 헤더·Host/Origin·멱등성)을 여기서 건다.
// 개별 엔드포인트(`/api/v1/...`)는 `routes` 콜백이 `/api/v1` 접두 아래에 등록한다.

export const API_PREFIX = '/api/v1';
export const JSON_BODY_LIMIT = 1024 * 1024;

export interface AppDeps {
  repo: RepoDeps;
  clock: Clock;
  ids: IdGen;
  bus: EventBus;
  log: ModuleLogger;
  access?: AccessLogger;
  health: HealthCheck;
  publicOrigin: string;
  clientIpHeader: string;
  /** 추가 허용 `Host` 이름(개발 모드 `localhost` 등) */
  extraHosts?: string[];
  /** 릴리즈 API(12 9절) */
  release?: ReleaseFlow;
  /** 티켓 상세의 막힘 사유 조회(없으면 선행 티켓 기준 기본값만) */
  explainJob?: ExplainJob;
  extraOrigins?: string[];
  /** 있으면 `/api/v1`에 인증·CSRF·요청 제한과 `/auth/*`를 건다(11 3절). 없으면 인증 없는 골격 시험용 */
  auth?: AuthOptions;
  /** 있으면 티켓·코멘트·질문·승인·첨부 API(12 5~7절)를 건다. 첨부는 `<dataRoot>/attachments/`에 저장 */
  dataRoot?: string;
  /** 지원하는 마일스톤(티켓 유형 게이트). 기본 `CURRENT_MILESTONE` */
  milestone?: Milestone;
  /** 있으면 프로젝트·설정·비밀정보 API(12 4.1·4.4절)를 건다(`dataRoot` 필요) */
  projectApi?: ProjectApiOptions;
  /** 있으면 미팅룸 API(12 미팅·23)를 건다(`dataRoot` 필요) */
  meeting?: MeetingService;
  /** 있으면 디스크 정리 API(12 11.5절)를 건다 */
  cleanup?: CleanupRunner;
  /** 있으면 자가 장애 감지(DET-1·5)를 연결하고 자가 장애 API(12 11.6절)를 건다 */
  selfHeal?: {
    service: SelfHealService;
    runtime: SelfHealRuntime;
    updater?: IncidentRouteDeps['updater'];
    version?: IncidentRouteDeps['version'];
    currentUpdate?: IncidentRouteDeps['currentUpdate'];
    /** 업데이트 프로세스가 없으면 던진다(운영 반영 승인 전 확인) */
    assertApplyReady?: () => void;
    apply?: IncidentRouteDeps['apply'];
  };
  /** 있으면 알림·푸시 구독 API(12 11.2절)를 건다. 값은 VAPID 공개키(없으면 `/push/public-key`는 503) */
  notifications?: { vapidPublicKey: string | null };
  /** 있으면 `GET /system/resources`(12 11.4절)를 건다 */
  resources?: ResourceStatusProvider;
  /** 있으면 로그·시스템 상태 API(12 11.3절)를 건다(`dataRoot` 필요) */
  ops?: {
    serverLog: Pick<ServerLogger, 'setLevel' | 'enableTemporaryDebug'>;
    clientErrors: Pick<ClientErrorLogger, 'log'>;
    appVersion: string;
    system: Omit<SystemRouteDeps, 'repo' | 'clock' | 'clientIpHeader' | 'dataRoot' | 'resources'>;
  };
  /** 빌드된 웹(`apps/web/dist`) 폴더. `index.html`이 있으면 `/api`·`/healthz` 밖의 GET을 정적으로 제공 */
  webRoot?: string;
  /** SSE 출력(이벤트 데이터·로그 항목)에 적용하는 비밀값 마스커(SEC-32) */
  masker?: Masker;
  /** SSE 반복 타이머(시험용 교체). 기본은 실제 타이머 */
  sseTimers?: SseTimers;
}

export type RouteRegistrar = (api: FastifyInstance, deps: AppDeps) => void | Promise<void>;

declare module 'fastify' {
  interface FastifyRequest {
    startedAtMs: number;
  }
}

export function buildApp(deps: AppDeps, routes?: RouteRegistrar): FastifyInstance {
  const policy: HostOriginPolicy = policyFromPublicOrigin(deps.publicOrigin, {
    hosts: deps.extraHosts,
    origins: deps.extraOrigins,
  });
  const hsts = new URL(deps.publicOrigin).protocol === 'https:';

  const app = Fastify({
    logger: false,
    bodyLimit: JSON_BODY_LIMIT,
    // 클라이언트가 보낸 X-Request-ID는 믿지 않고 서버가 만든다(12 1.2절).
    requestIdHeader: false,
    genReqId: () => deps.ids.next(),
    forceCloseConnections: true,
    trustProxy: false,
  });

  const authService = deps.auth ? new AuthService(deps.repo, deps.clock, deps.auth) : null;

  app.decorateRequest('startedAtMs', 0);
  registerIdempotency(app, deps.repo);

  // 상관관계 ID(요청 ID)를 로그 컨텍스트로 전파하고 헤더·보안 헤더를 단다.
  app.addHook('onRequest', (request, reply, done) => {
    request.startedAtMs = deps.clock.now();
    void reply.header('X-Request-ID', request.id);
    applySecurityHeaders(reply, request.url.split('?')[0] ?? '/', { hsts });
    runWithLogContext({ requestId: request.id }, done);
  });

  app.addHook('onRequest', async (request) => {
    const path = request.url.split('?')[0] ?? '/';
    assertHostAllowed(policy, request, path);
    try {
      assertOriginAllowed(policy, request);
    } catch (e) {
      // SEC-36: 출처가 다른 요청의 거부를 감사 로그에 남긴다.
      if (authService && path.startsWith(`${API_PREFIX}/`)) {
        authService.audit('request.csrf_denied', 'denied', {
          ip: clientIp(request, deps.clientIpHeader),
          targetType: 'request',
          targetId: `${request.method} ${path}`,
        });
      }
      throw e;
    }
  });

  app.addHook('onResponse', async (request, reply) => {
    deps.access?.log({
      method: request.method,
      url: request.url,
      status: reply.statusCode,
      durationMs: Math.max(0, deps.clock.now() - request.startedAtMs),
      ip: clientIp(request, deps.clientIpHeader),
      requestId: request.id,
    });
  });

  const errorCodes = new WeakMap<object, string>();
  // 21 3.1절 DET-5: 5xx 급증. `/healthz`와 계정 없음의 503은 제외한다.
  app.addHook('onResponse', async (request, reply) => {
    if (!deps.selfHeal || reply.statusCode < 500) return;
    const route = request.routeOptions?.url ?? '';
    if (route === '' || route === '/healthz') return;
    deps.selfHeal.runtime.onResponse({
      at: deps.clock.now(),
      method: request.method,
      route,
      status: reply.statusCode,
      errorClass: 'InternalError',
      requestId: request.id,
      noAccount: errorCodes.get(request) === 'setup_required',
    });
  });

  app.setErrorHandler((error, request, reply) => {
    const { api, internal } = toApiError(error);
    if (internal) {
      deps.log.error('http.unhandled_error', '처리되지 않은 오류', {
        err: error,
        method: request.method,
        path: request.url.split('?')[0],
      });
      // 21 3.1절 DET-1: 처리되지 않은 API 예외(감지기가 던져도 응답에는 영향이 없다)
      try {
        deps.selfHeal?.runtime.onException(error, {
          source: 'api',
          route: request.routeOptions?.url,
          method: request.method,
          requestId: request.id,
        });
      } catch {
        /* 무시 */
      }
    }
    errorCodes.set(request, api.code);
    return sendApiError(reply, api, request.id);
  });

  const web = resolveWebAssets(deps.webRoot);
  app.setNotFoundHandler(async (request, reply) => {
    if (web && (await serveWeb(web, request, reply))) return reply;
    return sendApiError(reply, notFound(), request.id);
  });

  // SEC-9: 인증 없이 응답하는 경로. 본문은 `ok`뿐이고 실패 사유는 로그에만 남긴다.
  app.get('/healthz', async (_request, reply) => {
    const r = deps.health();
    void reply.type('text/plain; charset=utf-8');
    if (r.ok) return 'ok';
    deps.log.error('health.failed', '상태 점검 실패', { reason: r.reason });
    void reply.code(503);
    return 'unavailable';
  });

  if (routes || authService || deps.dataRoot) {
    void app.register(
      async (api) => {
        registerLastEventIdHeader(api, deps.bus);
        if (authService) registerAuth(api, authService, { clientIpHeader: deps.clientIpHeader });
        if (deps.dataRoot) {
          const ticketApi = await registerTicketApi(api, {
            repo: deps.repo,
            bus: deps.bus,
            dataRoot: deps.dataRoot,
            clientIpHeader: deps.clientIpHeader,
            ...(deps.projectApi ? { git: deps.projectApi.git } : {}),
            ...(deps.milestone ? { milestone: deps.milestone } : {}),
            ...(deps.release ? { release: deps.release } : {}),
            ...(deps.explainJob ? { explainJob: deps.explainJob } : {}),
            ...(deps.selfHeal?.assertApplyReady
              ? { applyReady: deps.selfHeal.assertApplyReady }
              : {}),
          });
          if (deps.meeting) {
            registerMeetingRoutes(api, { repo: deps.repo, bus: deps.bus, meeting: deps.meeting });
          }
          if (deps.selfHeal) {
            registerIncidentRoutes(api, {
              repo: deps.repo,
              service: deps.selfHeal.service,
              tickets: ticketApi.tickets,
              clientIpHeader: deps.clientIpHeader,
              ...(deps.selfHeal.updater ? { updater: deps.selfHeal.updater } : {}),
              ...(deps.selfHeal.version ? { version: deps.selfHeal.version } : {}),
              ...(deps.selfHeal.currentUpdate
                ? { currentUpdate: deps.selfHeal.currentUpdate }
                : {}),
              ...(deps.selfHeal.apply ? { apply: deps.selfHeal.apply } : {}),
            });
          }
        }
        if (deps.dataRoot && deps.projectApi) {
          registerProjectApi(api, {
            repo: deps.repo,
            bus: deps.bus,
            dataRoot: deps.dataRoot,
            clientIpHeader: deps.clientIpHeader,
            options: {
              ...deps.projectApi,
              ...(deps.auth ? { masterKey: deps.auth.masterKey } : {}),
              ...(deps.masker ? { masker: deps.masker } : {}),
            },
          });
        }
        if (deps.notifications) {
          registerNotificationRoutes(api, {
            repo: deps.repo,
            vapidPublicKey: deps.notifications.vapidPublicKey,
          });
        }
        if (deps.dataRoot) {
          registerRunRoutes(api, { repo: deps.repo, dataRoot: deps.dataRoot, masker: deps.masker });
          registerDashboardRoutes(api, { repo: deps.repo, resources: deps.resources ?? null });
        }
        if (deps.dataRoot && deps.ops) {
          registerLogRoutes(api, {
            repo: deps.repo,
            dataRoot: deps.dataRoot,
            clock: deps.clock,
            clientIpHeader: deps.clientIpHeader,
            masker: deps.masker,
            serverLog: deps.ops.serverLog,
            clientErrors: deps.ops.clientErrors,
            appVersion: deps.ops.appVersion,
            toolVersions: () => null,
          });
          registerSystemRoutes(api, {
            ...deps.ops.system,
            repo: deps.repo,
            clock: deps.clock,
            clientIpHeader: deps.clientIpHeader,
            dataRoot: deps.dataRoot,
            resources: deps.resources ?? null,
          });
        }
        if (deps.resources) registerSystemResourcesRoute(api, deps.resources);
        if (deps.cleanup) {
          registerCleanupRoutes(api, {
            runner: deps.cleanup,
            repo: deps.repo,
            clientIpHeader: deps.clientIpHeader,
          });
        }
        if (deps.dataRoot) {
          registerSse(api, {
            repo: deps.repo,
            bus: deps.bus,
            dataRoot: deps.dataRoot,
            ...(deps.masker ? { masker: deps.masker } : {}),
            ...(deps.sseTimers ? { timers: deps.sseTimers } : {}),
          });
        }
        if (routes) await routes(api, deps);
        // `/api/v1` 아래 미등록 경로도 같은 오류 형식(404)이다.
      },
      { prefix: API_PREFIX },
    );
  }
  return app;
}

export { ApiError };
