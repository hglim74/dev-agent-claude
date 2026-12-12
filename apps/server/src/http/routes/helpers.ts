import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import '@fastify/multipart';
import type { IncomingFile } from '../../workflows/attachment-store.js';
import { svcError } from '../../workflows/errors.js';
import { ApiError, validationFailed } from '../errors.js';
import { clientIp } from '../security/origin.js';

// 12 1절 공통 규칙을 라우트가 함께 쓰는 도우미.

/** 인증 훅이 채운 관리자 ID. 인증이 없는 골격 시험에서는 401이 아니라 설정 오류다. */
export function adminId(request: FastifyRequest): string {
  if (request.userId === null || request.userId === undefined) {
    throw new ApiError('unauthenticated', '로그인이 필요합니다.');
  }
  return request.userId;
}

export interface ParsedBody {
  payload: unknown;
  files: IncomingFile[];
}

/**
 * JSON 본문 또는 `multipart/form-data`(JSON 부분 `payload` + 파일 부분 `files`)를 읽는다(12 1.1절).
 * 파일 크기·개수 한도 초과는 `413`·`422 attachment_limit`으로 바꾼다.
 */
export async function readBody(request: FastifyRequest): Promise<ParsedBody> {
  if (!request.isMultipart()) return { payload: request.body ?? {}, files: [] };
  const files: IncomingFile[] = [];
  let payload: unknown = {};
  try {
    for await (const part of request.parts()) {
      if (part.type === 'file') {
        if (part.fieldname !== 'files') {
          part.file.resume();
          throw validationFailed([
            { path: part.fieldname, message: '파일 부분의 이름은 files입니다.' },
          ]);
        }
        files.push({ fileName: part.filename, data: await part.toBuffer() });
      } else if (part.fieldname === 'payload') {
        try {
          payload = JSON.parse(String(part.value));
        } catch {
          throw validationFailed([{ path: 'payload', message: 'JSON이 아닙니다.' }]);
        }
      }
    }
  } catch (e) {
    const code = (e as { code?: string }).code;
    if (code === 'FST_FILES_LIMIT' || code === 'FST_PARTS_LIMIT') {
      throw svcError('attachment_limit', '첨부는 대상당 10개까지입니다.');
    }
    throw e;
  }
  return { payload, files };
}

export const ipOf = (request: FastifyRequest, header: string): string => clientIp(request, header);

/** `Content-Disposition`의 파일 이름(RFC 5987) */
export function contentDisposition(kind: 'inline' | 'attachment', fileName: string): string {
  const ascii = fileName.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  return `${kind}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(fileName)}`;
}

export function created<T>(reply: FastifyReply, body: T): FastifyReply {
  return reply.code(201).send(body);
}

/** `재인증` 권한: 최근 10분 안의 재인증을 요구한다(SEC-8). 인증 계층이 없으면 건너뛴다. */
export function reauthChecker(
  api: FastifyInstance,
  request: FastifyRequest,
  header: string,
): () => void {
  return () => api.authz?.service.assertReauth(request.authSession, request, ipOf(request, header));
}
