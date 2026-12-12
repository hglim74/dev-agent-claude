import type { FastifyInstance } from 'fastify';
import type { Masker } from '../../config/secrets/index.js';
import type { RepoDeps } from '../../db/repos/deps.js';
import type { EventBus } from '../../events/bus.js';
import { StreamRegistry, systemTimers, type SseTimers } from './channel.js';
import { registerEventStream } from './events.js';
import { registerRunLogStreams } from './run-log.js';

export interface SseDeps {
  repo: RepoDeps;
  bus: EventBus;
  dataRoot: string;
  masker?: Masker;
  timers?: SseTimers;
}

/** 12 10절 실시간 스트림 3종을 `/api/v1` 아래에 등록한다. */
export function registerSse(api: FastifyInstance, d: SseDeps): void {
  const timers = d.timers ?? systemTimers;
  const registry = new StreamRegistry();
  const authz = (api as { authz?: FastifyInstance['authz'] }).authz;
  const isSessionActive = authz ? (id: string) => authz.service.isSessionActive(id) : undefined;
  const common = {
    repo: d.repo,
    timers,
    registry,
    ...(d.masker ? { masker: d.masker } : {}),
    ...(isSessionActive ? { isSessionActive } : {}),
  };
  registerEventStream(api, { ...common, bus: d.bus });
  registerRunLogStreams(api, { ...common, dataRoot: d.dataRoot });
}

/** 12 10.2절 1항: GET 응답에 조회 시점의 최신 이벤트 번호를 준다. 라우트보다 먼저 등록해야 모두에 걸린다. */
export function registerLastEventIdHeader(api: FastifyInstance, bus: EventBus): void {
  api.addHook('onSend', async (request, reply, payload) => {
    if (request.method === 'GET' && !reply.hasHeader('X-Last-Event-ID')) {
      void reply.header('X-Last-Event-ID', String(bus.lastId));
    }
    return payload;
  });
}

export * from './channel.js';
