import type { FastifyInstance } from 'fastify';
import type { ResourceStatusProvider } from '../../resources/monitor.js';

// 12 11.4절: `GET /system/resources`(관리자, 읽기 전용). 임계값 변경은 설정의 `resources.*`다.

export function registerSystemResourcesRoute(
  api: FastifyInstance,
  provider: ResourceStatusProvider,
): void {
  api.get('/system/resources', async () => {
    const s = provider.status();
    return {
      sampledAt: s.sampledAt,
      memory: s.memory,
      load: s.load,
      disk: s.disk,
      slots: s.slots,
      paused: s.paused,
      queuedByReason: provider.queuedByReason(),
    };
  });
}
