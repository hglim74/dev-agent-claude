import { existsSync, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { FastifyReply, FastifyRequest } from 'fastify';

// 13 7절·02 5절: 서버가 빌드된 웹 정적 파일을 제공한다(앱 셸). API·`/healthz`는 건드리지 않는다.
// - 존재하는 파일만 그대로 내보내고, 확장자 없는 경로(SPA 라우트)는 `index.html`로 대신한다.
// - 경로 이탈(`..`·인코딩·널 문자)은 거부하고, 확장자가 있는 없는 파일은 404다.

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2',
};

export interface WebAssets {
  root: string;
}

/** `<root>/index.html`이 있어야 웹을 제공한다. 없으면 null(웹 미빌드 환경) */
export function resolveWebAssets(root: string | undefined): WebAssets | null {
  if (!root) return null;
  const abs = path.resolve(root);
  return existsSync(path.join(abs, 'index.html')) ? { root: abs } : null;
}

function isApiPath(p: string): boolean {
  return p === '/api' || p.startsWith('/api/') || p === '/healthz';
}

/** 요청 경로를 `root` 안의 절대 경로로 바꾼다. 벗어나면 null */
export function safeJoin(root: string, urlPath: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(urlPath);
  } catch {
    return null;
  }
  if (decoded.includes('\0') || decoded.includes('\\')) return null;
  const full = path.resolve(root, `.${decoded.startsWith('/') ? '' : '/'}${decoded}`);
  if (full !== root && !full.startsWith(root + path.sep)) return null;
  return full;
}

function cacheControl(file: string, root: string): string {
  const rel = path.relative(root, file);
  // 해시가 붙은 산출물만 오래 캐시한다. 앱 셸 진입점·서비스 워커·manifest는 항상 재검증한다.
  return rel.startsWith(`assets${path.sep}`) ? 'public, max-age=31536000, immutable' : 'no-cache';
}

/** 정적 파일 응답. 처리했으면 true, 웹이 맡지 않는 요청이면 false */
export async function serveWeb(
  assets: WebAssets,
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<boolean> {
  if (request.method !== 'GET' && request.method !== 'HEAD') return false;
  const urlPath = request.url.split('?')[0] ?? '/';
  if (isApiPath(urlPath)) return false;

  const target = safeJoin(assets.root, urlPath);
  if (!target) return false;

  let file = target;
  let isFile = false;
  try {
    isFile = statSync(file).isFile();
  } catch {
    isFile = false;
  }
  if (!isFile) {
    // 확장자가 있는 요청(없는 자산)은 SPA 대체 응답이 아니라 404로 둔다.
    if (path.extname(urlPath) !== '') return false;
    file = path.join(assets.root, 'index.html');
  }

  const ext = path.extname(file).toLowerCase();
  const body = await readFile(file);
  void reply
    .code(200)
    .header('Content-Type', MIME[ext] ?? 'application/octet-stream')
    .header('Cache-Control', cacheControl(file, assets.root));
  await reply.send(request.method === 'HEAD' ? undefined : body);
  return true;
}
