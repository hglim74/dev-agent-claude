import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import type { ResourceStatus } from '../../resources/monitor.js';
import { registerSystemResourcesRoute } from './system-resources.js';

// 12 11.4절 응답 모양. 읽지 못한 값은 null이다.

const STATUS: ResourceStatus = {
  sampledAt: 1765440000000,
  memory: {
    availableGiB: 2.1,
    effectiveGiB: 0.6,
    assign: 3,
    pause: 1.5,
    emergency: 0.75,
    resume: 4,
  },
  load: { value: null, cpuCount: 12, assign: 0.75, pause: 1.5, resume: 0.6 },
  disk: { freeGb: 31.5, blocked: false, assign: 5, pause: 2, resume: 6 },
  slots: { ai: { running: 1, max: 2 }, build: { running: 0, max: 1 } },
  paused: [
    {
      ticketKey: 'SHOP-15',
      jobId: '01JAB',
      ticketId: 't1',
      pause: {
        cause: 'memory',
        detail: { value: 1.2, threshold: 1.5 },
        stage: 'claude',
        pausedAt: 1765439500000,
        pauseCount: 1,
        promotedAt: null,
      },
    },
  ],
};

describe('GET /system/resources', () => {
  it('측정값·임계값·슬롯·정지 작업·대기 사유 집계를 돌려준다', async () => {
    const app = Fastify();
    registerSystemResourcesRoute(app, {
      status: () => STATUS,
      queuedByReason: () => ({ resource: 1, dependency: 2 }),
    });
    const res = await app.inject({ url: '/system/resources' });
    expect(res.statusCode).toBe(200);
    const body = res.json<Record<string, unknown>>();
    expect(Object.keys(body).sort()).toEqual(
      ['disk', 'load', 'memory', 'paused', 'queuedByReason', 'sampledAt', 'slots'].sort(),
    );
    expect(body.queuedByReason).toEqual({ resource: 1, dependency: 2 });
    expect((body.load as { value: unknown }).value).toBeNull();
    expect((body.paused as { ticketKey: string }[])[0]?.ticketKey).toBe('SHOP-15');
    await app.close();
  });
});
