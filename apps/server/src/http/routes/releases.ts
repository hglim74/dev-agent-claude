import fs from 'node:fs';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { RepoDeps } from '../../db/repos/deps.js';
import { getTicket } from '../../db/repos/index.js';
import { ticketSummaries } from '../../workflows/dto.js';
import type { ReleaseFlow } from '../../workflows/release-flow.js';
import { svcError } from '../../workflows/errors.js';
import { notFound, parseWith } from '../errors.js';
import { setEtag } from '../if-match.js';
import { adminId, contentDisposition, created, ipOf } from './helpers.js';

// 12 9절: 릴리즈 생성·입력, 수동 단계 완료, 출시 관리(rollout), 승격.
// 비율은 API에서 0 초과 1 이하의 소수다(`0.1` = 10%). % 변환은 클라이언트가 한다.

const TRACK = z.enum(['internal', 'alpha', 'beta', 'production']);
const FRACTION = z.number().gt(0).lte(1);
const NOTES = z.record(z.string().min(1).max(20), z.string());

const CreateSchema = z.object({
  title: z.string().max(200).optional(),
  description: z.string().max(20000).optional(),
  priority: z.enum(['low', 'medium', 'high', 'urgent']).optional(),
  versionName: z.string().min(1).max(40),
  versionCode: z.number().int().positive().optional(),
  track: TRACK.optional(),
  userFraction: FRACTION.optional(),
  releaseNotes: NOTES.optional(),
  buildFilesDigest: z.string().min(1).max(128),
});

const PatchSchema = z.object({
  versionName: z.string().min(1).max(40).optional(),
  versionCode: z.number().int().positive().optional(),
  track: TRACK.optional(),
  userFraction: FRACTION.optional(),
  releaseNotes: NOTES.optional(),
});

const CompleteSchema = z.object({
  stepIds: z.array(z.string().min(1)).min(1).max(20),
  note: z.string().max(5000).optional(),
});

const RolloutSchema = z.object({
  action: z.enum(['increase', 'halt', 'resume', 'complete']),
  userFraction: FRACTION.optional(),
  expected: z.object({
    status: z.string().min(1),
    userFraction: z.number().nullable(),
  }),
});

const PromotionSchema = z.object({
  track: TRACK,
  userFraction: FRACTION.optional(),
  releaseNotes: NOTES,
});

export interface ReleaseRouteDeps {
  repo: RepoDeps;
  flow: ReleaseFlow;
  clientIpHeader: string;
}

export function registerReleaseRoutes(api: FastifyInstance, d: ReleaseRouteDeps): void {
  const reauth = (request: Parameters<typeof ipOf>[0]): void => {
    api.authz?.service.assertReauth(request.authSession, request, ipOf(request, d.clientIpHeader));
  };
  const pair = (ticketId: string): { ticket: unknown; release: unknown } => {
    const row = getTicket(d.repo, ticketId);
    if (!row) throw notFound('티켓을 찾을 수 없습니다.');
    return { ticket: ticketSummaries(d.repo, [row])[0], release: d.flow.releaseView(ticketId) };
  };

  api.get<{ Params: { project: string } }>(
    '/projects/:project/releases/defaults',
    async (request) => d.flow.defaults(request.params.project),
  );

  api.get<{ Params: { project: string } }>('/projects/:project/releases', async (request) => ({
    items: d.flow.listReleases(request.params.project).map((r) => pair(r.ticketId)),
    nextCursor: null,
  }));

  api.post<{ Params: { project: string } }>(
    '/projects/:project/releases',
    { config: { idempotent: true } },
    async (request, reply) => {
      const b = parseWith(CreateSchema, request.body);
      // SEC-35: 빌드 파일이 바뀌었으면 확인한 digest와 재인증이 있어야 시작할 수 있다.
      const def = await d.flow.defaults(request.params.project);
      if (def.deployTarget === 'google_play' && def.buildFiles.changed.length > 0) {
        reauth(request);
      }
      if (b.buildFilesDigest !== def.buildFiles.digest) {
        throw svcError(
          'stale_target',
          '빌드 관련 파일이 확인한 이후 바뀌었습니다. 화면을 새로 고치세요.',
          {
            current: { digest: def.buildFiles.digest, changed: def.buildFiles.changed },
          },
        );
      }
      const { ticket } = await d.flow.createReleaseTicket(
        request.params.project,
        {
          ...(b.title !== undefined ? { title: b.title } : {}),
          ...(b.description !== undefined ? { description: b.description } : {}),
          ...(b.priority !== undefined ? { priority: b.priority } : {}),
          versionName: b.versionName,
          ...(b.versionCode !== undefined ? { versionCode: b.versionCode } : {}),
          ...(b.track !== undefined ? { track: b.track } : {}),
          ...(b.userFraction !== undefined ? { userFraction: b.userFraction * 100 } : {}),
          ...(b.releaseNotes !== undefined ? { releaseNotes: b.releaseNotes } : {}),
          buildFilesDigest: b.buildFilesDigest,
        },
        adminId(request),
      );
      return created(reply, pair(ticket.id));
    },
  );

  api.get<{ Params: { ticket: string } }>('/tickets/:ticket/release', async (request, reply) => {
    const rel = d.flow.releaseView(request.params.ticket);
    setEtag(reply, rel.updatedAt);
    return rel;
  });

  api.patch<{ Params: { ticket: string } }>('/tickets/:ticket/release', async (request, reply) => {
    const b = parseWith(PatchSchema, request.body);
    const rel = d.flow.patchRelease(request.params.ticket, {
      ...(b.versionName !== undefined ? { versionName: b.versionName } : {}),
      ...(b.versionCode !== undefined ? { versionCode: b.versionCode } : {}),
      ...(b.track !== undefined ? { track: b.track } : {}),
      ...(b.userFraction !== undefined ? { userFraction: b.userFraction } : {}),
      ...(b.releaseNotes !== undefined ? { releaseNotes: b.releaseNotes } : {}),
    });
    setEtag(reply, rel.updatedAt);
    return rel;
  });

  api.get<{ Params: { ticket: string } }>(
    '/tickets/:ticket/release/artifact',
    async (request, reply) => {
      const f = d.flow.artifactDownload(request.params.ticket);
      void reply
        .header('Content-Type', 'application/octet-stream')
        .header('Content-Disposition', contentDisposition('attachment', f.fileName))
        .header('Content-Length', String(fs.statSync(f.abs).size))
        .header('X-Content-Type-Options', 'nosniff');
      return reply.send(fs.createReadStream(f.abs));
    },
  );

  api.post<{ Params: { ticket: string } }>(
    '/tickets/:ticket/release/manual-steps/complete',
    { config: { idempotent: true } },
    async (request, reply) => {
      const b = parseWith(CompleteSchema, request.body);
      d.flow.completeManualSteps(
        request.params.ticket,
        { stepIds: b.stepIds, ...(b.note !== undefined ? { note: b.note } : {}) },
        adminId(request),
      );
      return reply.code(202).send({ accepted: true });
    },
  );

  api.get<{ Params: { ticket: string } }>('/tickets/:ticket/release/rollout', async (request) =>
    d.flow.getRollout(request.params.ticket),
  );

  api.post<{ Params: { ticket: string } }>(
    '/tickets/:ticket/release/rollout',
    { config: { idempotent: true } },
    async (request, reply) => {
      const b = parseWith(RolloutSchema, request.body);
      // "출시 중단" 외의 출시 조절은 재인증이 필요하다(12 9.3절).
      if (b.action !== 'halt') reauth(request);
      const res = await d.flow.requestRollout(
        request.params.ticket,
        {
          action: b.action,
          ...(b.userFraction !== undefined ? { userFraction: b.userFraction } : {}),
          expected: b.expected,
        },
        adminId(request),
      );
      return reply.code(202).send(res);
    },
  );

  api.post<{ Params: { ticket: string } }>(
    '/tickets/:ticket/release/promotions',
    { config: { idempotent: true } },
    async (request, reply) => {
      const b = parseWith(PromotionSchema, request.body);
      const { approvalId } = await d.flow.requestPromotion(
        request.params.ticket,
        {
          track: b.track,
          ...(b.userFraction !== undefined ? { userFraction: b.userFraction } : {}),
          releaseNotes: b.releaseNotes,
        },
        adminId(request),
      );
      return created(reply, { approval: { id: approvalId } });
    },
  );
}
