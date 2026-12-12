import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import { getTestRoot } from '../../test/harness/test-root.js';
import { resolveWebAssets, safeJoin, serveWeb } from './static-web.js';

let root: string;
let outside: string;

beforeAll(() => {
  const base = fs.mkdtempSync(path.join(getTestRoot().root, 'web-'));
  root = path.join(base, 'dist');
  outside = path.join(base, 'secret.txt');
  fs.mkdirSync(path.join(root, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(root, 'index.html'), '<!doctype html><title>app</title>');
  fs.writeFileSync(path.join(root, 'sw.js'), 'self.skipWaiting()');
  fs.writeFileSync(path.join(root, 'manifest.webmanifest'), '{}');
  fs.writeFileSync(path.join(root, 'assets', 'app-abc123.js'), 'console.log(1)');
  fs.writeFileSync(outside, 'SECRET');
});

afterAll(() => {
  fs.rmSync(path.dirname(root), { recursive: true, force: true });
});

function build() {
  const assets = resolveWebAssets(root)!;
  const app = Fastify({ logger: false });
  app.setNotFoundHandler(async (request, reply) => {
    if (await serveWeb(assets, request, reply)) return reply;
    return reply.code(404).send({ error: { code: 'not_found' } });
  });
  return app;
}

describe('정적 웹 제공 (13 7절)', () => {
  it('index.html이 없으면 제공하지 않는다', () => {
    expect(resolveWebAssets(undefined)).toBeNull();
    expect(resolveWebAssets(path.join(root, 'nope'))).toBeNull();
    expect(resolveWebAssets(root)).not.toBeNull();
  });

  it('존재하는 파일은 형식과 캐시 규칙에 맞게 내보낸다', async () => {
    const app = build();
    const js = await app.inject({ url: '/assets/app-abc123.js' });
    expect(js.statusCode).toBe(200);
    expect(js.headers['content-type']).toContain('text/javascript');
    expect(js.headers['cache-control']).toContain('immutable');
    const sw = await app.inject({ url: '/sw.js' });
    expect(sw.headers['cache-control']).toBe('no-cache');
    const mf = await app.inject({ url: '/manifest.webmanifest' });
    expect(mf.headers['content-type']).toContain('application/manifest+json');
  });

  it('SPA 라우트(확장자 없음)는 index.html로 대신한다', async () => {
    const app = build();
    for (const url of ['/', '/login', '/t/SHOP-12?x=1', '/p/shop/spec']) {
      const r = await app.inject({ url });
      expect(r.statusCode).toBe(200);
      expect(r.headers['content-type']).toContain('text/html');
      expect(r.body).toContain('<title>app</title>');
      expect(r.headers['cache-control']).toBe('no-cache');
    }
    const head = await app.inject({ method: 'HEAD', url: '/login' });
    expect(head.statusCode).toBe(200);
    expect(head.body).toBe('');
  });

  it('없는 자산·API·healthz·쓰기 요청은 웹이 맡지 않는다', async () => {
    const app = build();
    expect((await app.inject({ url: '/assets/missing.js' })).statusCode).toBe(404);
    expect((await app.inject({ url: '/api/v1/nothing' })).statusCode).toBe(404);
    expect((await app.inject({ url: '/api' })).statusCode).toBe(404);
    expect((await app.inject({ url: '/healthz/x' })).statusCode).toBe(200); // 정확히 /healthz만 제외
    expect((await app.inject({ method: 'POST', url: '/login' })).statusCode).toBe(404);
  });

  it('경로 이탈은 거부한다', async () => {
    const app = build();
    for (const url of [
      '/..%2Fsecret.txt',
      '/%2e%2e/secret.txt',
      '/assets/..%5C..%5Csecret.txt',
      '/%00',
    ]) {
      const r = await app.inject({ url });
      expect(r.body).not.toContain('SECRET');
    }
    expect(safeJoin(root, '/../secret.txt')).toBeNull();
    expect(safeJoin(root, '/%E0%A4%A')).toBeNull();
    expect(safeJoin(root, '/a\\b')).toBeNull();
    expect(safeJoin(root, '/ok/file.js')).toBe(path.join(root, 'ok', 'file.js'));
  });
});
