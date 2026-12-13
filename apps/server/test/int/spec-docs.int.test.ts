/* eslint-disable @typescript-eslint/no-explicit-any -- 응답을 느슨하게 읽는 시험 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { toApiError } from '../../src/http/errors.js';
import { registerSpecRoutes } from '../../src/http/routes/spec.js';
import { FakeClock } from '../../src/adapters/host/clock.js';
import { SequentialIdGen } from '../../src/adapters/host/id-gen.js';
import { SystemGitCli } from '../../src/adapters/git/git-cli.js';
import { openDb } from '../../src/db/client.js';
import { runMigrations } from '../../src/db/migrate.js';
import {
  addSpecApproval,
  createProject,
  createTicket,
  getProject,
  type RepoDeps,
} from '../../src/db/repos/index.js';
import { tickets } from '../../src/db/schema/index.js';
import { eq } from 'drizzle-orm';
import { SpecService } from '../../src/workflows/spec/service.js';
import type { ProjectService } from '../../src/workflows/project-service.js';
import { getTestRoot } from '../harness/test-root.js';

// Step 41: spec 색인·트리·렌더링·버전·diff (06 4.1~4.2·6절, 12 8.1절). 실제 git 저장소를 쓴다.

let n = 0;

async function setup() {
  const dir = path.join(getTestRoot().root, `spec-int-${++n}`);
  fs.mkdirSync(path.join(dir, 'spec', 'design'), { recursive: true });
  const g = (...a: string[]): string =>
    execFileSync(
      'git',
      ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...a],
      { encoding: 'utf8' },
    );
  const commit = (msg: string): string => {
    g('add', '-A');
    g('commit', '-q', '-m', msg);
    return g('rev-parse', 'HEAD').trim();
  };
  g('init', '-q', '-b', 'main');
  const w = (rel: string, body: string) => {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), body);
  };
  const h = openDb({ file: ':memory:' });
  await runMigrations(h);
  const deps: RepoDeps = { db: h.db, clock: new FakeClock(), ids: new SequentialIdGen() };
  const project = createProject(deps, {
    slug: 'alpha',
    ticketPrefix: 'ALP',
    name: 'Alpha',
    stack: 'node',
    folderPath: dir,
    createdVia: 'onboarding',
  });
  const projects = { resolve: () => getProject(deps, project.id) } as unknown as ProjectService;
  const svc = new SpecService({
    repo: deps,
    git: new SystemGitCli(),
    projects,
    ctx: { dataRoot: path.join(dir, '.data'), homeDir: os.homedir() },
  });
  return { dir, g, w, commit, deps, project, svc };
}

describe('spec 조회 (Step 41)', () => {
  it('트리·버전·제목·폐기·검색·file·history·diff', async () => {
    const { w, commit, svc, deps, project, g } = await setup();
    w('spec/README.md', '# 색인\n');
    w('spec/design/api.md', '# API 설계\n\n로그인 잠금 5회\n');
    w('spec/old.md', '# 옛 문서\n> 문서 상태: 폐기\n');
    w('spec/img.png', 'x');
    w('docs/install.md', '# 설치\n');
    w('decisions.md', '# 결정\n');
    w('src/app.ts', 'x');
    commit('docs(spec): 초기 [ALP-1]\n\nTicket: ALP-1\nRun: R1\nSpec-Action: write\n');
    w('spec/design/api.md', '# API 설계\n\n로그인 잠금 3회\n');
    const c2 = commit('docs(spec): 잠금 횟수 변경 [ALP-2]\n\nTicket: ALP-2\nSpec-Action: edit\n');
    w('spec/design/api.md', '# API 설계\n\n로그인 잠금 3회\n추가\n');
    const c3 = commit('손으로 수정');

    const t = await svc.tree('alpha');
    expect(t.headCommit).toBe(c3);
    const paths = t.items.map((d) => d.path);
    expect(paths).toEqual([
      'decisions.md',
      'docs/install.md',
      'spec/README.md',
      'spec/design/api.md',
      'spec/img.png',
    ]);
    const api = t.items.find((d) => d.path === 'spec/design/api.md')!;
    expect(api).toMatchObject({
      title: 'API 설계',
      version: 'v3',
      category: 'spec',
      approvalStatus: 'draft',
    });
    expect(t.items.find((d) => d.path === 'spec/README.md')).toMatchObject({
      category: 'index',
      approvalStatus: null,
    });
    expect(t.items.find((d) => d.path === 'spec/img.png')!.category).toBe('asset');
    const all = await svc.tree('alpha', { includeDeprecated: true });
    expect(all.items.find((d) => d.path === 'spec/old.md')!.approvalStatus).toBe('deprecated');

    // 승인 기록은 경로+blob 기준이다
    addSpecApproval(deps, {
      projectId: project.id,
      path: 'spec/design/api.md',
      blobSha: api.blobSha!,
      commitSha: c3,
      basis: 'manual',
    });
    expect(
      (await svc.tree('alpha', { approvalStatus: ['approved'] })).items.map((d) => d.path),
    ).toEqual(['spec/design/api.md']);

    // 미커밋 변경 배지
    w('spec/README.md', '# 색인\n수정\n');
    expect(
      (await svc.tree('alpha')).items.find((d) => d.path === 'spec/README.md')!.hasUncommitted,
    ).toBe(true);
    g('checkout', '-q', 'spec/README.md');

    // 검색
    const s = await svc.search('alpha', '잠금');
    expect(s.items.map((i) => [i.path, i.line])).toEqual([['spec/design/api.md', 3]]);
    expect((await svc.search('alpha', 'API')).items.some((i) => i.line === 0 || i.line > 0)).toBe(
      true,
    );
    await expect(svc.search('alpha', 'a')).rejects.toMatchObject({ code: 'validation_failed' });

    // file
    const f = await svc.file('alpha', { path: 'spec/design/api.md', render: true });
    expect(f.content).toContain('추가');
    expect(f.editable).toBe(false);
    expect((f as any).rendered.html).toContain('<h1');
    const old = await svc.file('alpha', { path: 'spec/design/api.md', commit: c2.slice(0, 8) });
    expect(old.content).not.toContain('추가');
    expect(old.document.version).toBe('v2');
    await expect(svc.file('alpha', { path: '../x', ref: undefined as any })).rejects.toMatchObject({
      code: 'path_denied',
    });
    await expect(svc.file('alpha', { path: 'src/app.ts' })).rejects.toMatchObject({
      code: 'path_denied',
    });
    await expect(svc.file('alpha', { path: 'spec/none.md' })).rejects.toMatchObject({
      code: 'not_found',
    });
    await expect(
      svc.file('alpha', { path: 'spec/README.md', commit: 'deadbeef1' }),
    ).rejects.toMatchObject({
      code: 'commit_not_found',
    });
    w('spec/big.md', 'x'.repeat(1024 * 1024 + 1));
    commit('big');
    await expect(svc.file('alpha', { path: 'spec/big.md' })).rejects.toMatchObject({
      code: 'file_too_large',
    });
    expect((await svc.raw('alpha', { path: 'spec/big.md' })).fileName).toBe('big.md');

    // history
    const h = await svc.history('alpha', 'spec/design/api.md');
    expect(h.items.map((r) => [r.version, r.author, r.ticketKey, r.summary])).toEqual([
      ['v3', 'external', null, '손으로 수정'],
      ['v2', 'admin', 'ALP-2', '잠금 횟수 변경'],
      ['v1', 'ai', 'ALP-1', '초기'],
    ]);
    expect(h.items[1]).toMatchObject({ linesAdded: 1, linesDeleted: 1, action: 'edit' });

    // diff
    const d = await svc.diff('alpha', { path: 'spec/design/api.md', to: c3 });
    expect(d.files[0]).toMatchObject({ linesAdded: 1, linesDeleted: 0 });
    expect(d.files[0]!.patch).toContain('+추가');
    const d2 = await svc.diff('alpha', {
      path: 'spec/design/api.md',
      from: c2,
      to: c3.slice(0, 10),
    });
    expect(d2.files[0]!.newContent).toContain('추가');
    await expect(
      svc.diff('alpha', { path: 'spec/README.md', to: 'abcdef0' }),
    ).rejects.toMatchObject({
      code: 'commit_not_found',
    });
    await expect(svc.diff('alpha', { path: 'spec/README.md' })).rejects.toMatchObject({
      code: 'validation_failed',
    });

    // 티켓 브랜치: vN+M, 새 문서 v0+1, 기본 브랜치 앞서감 표시, 브랜치 목록·티켓 변경
    const tk = createTicket(deps, {
      projectId: project.id,
      type: 'enhancement',
      title: '개정',
      origin: 'admin',
    });
    g('checkout', '-q', '-b', `ticket/${tk.key}`);
    w('spec/design/api.md', '# API 설계\n\n로그인 잠금 3회\n추가\n브랜치1\n');
    w('spec/new.md', '# 새 문서\n');
    commit(`docs(spec): 브랜치 수정 [${tk.key}]\n\nTicket: ${tk.key}\nSpec-Action: write\n`);
    w('spec/design/api.md', '# API 설계\n\n로그인 잠금 3회\n추가\n브랜치1\n브랜치2\n');
    commit(`docs(spec): 브랜치 수정2 [${tk.key}]\n\nTicket: ${tk.key}\nSpec-Action: write\n`);
    g('checkout', '-q', 'main');
    w('spec/design/api.md', '# API 설계\n\n로그인 잠금 3회\n추가\n(기본 변경)\n');
    commit('기본 브랜치 변경');
    deps.db.update(tickets).set({ status: 'spec_review' }).where(eq(tickets.id, tk.id)).run();

    const bt = await svc.tree('alpha', { ref: tk.key });
    const bapi = bt.items.find((x) => x.path === 'spec/design/api.md')!;
    expect(bapi).toMatchObject({
      version: 'v3+2',
      defaultVersion: 'v4',
      approvalStatus: 'in_review',
    });
    expect(bt.items.find((x) => x.path === 'spec/new.md')!.version).toBe('v0+1');
    expect(bt.items.find((x) => x.path === 'spec/README.md')!.version).toBe('v1');
    const main = await svc.tree('alpha');
    expect(main.items.find((x) => x.path === 'spec/design/api.md')!.revisingTicketKeys).toEqual([
      tk.key,
    ]);
    expect((await svc.branches('alpha')).items.map((b) => b.ref)).toEqual(['default', tk.key]);

    const bh = await svc.history('alpha', 'spec/design/api.md', tk.key);
    expect(bh.items.slice(0, 3).map((r) => r.version)).toEqual(['v3+2', 'v3+1', 'v3']);
    const ch = await svc.ticketChanges(tk.key);
    expect(ch.items.map((r) => [r.path, r.version]).sort()).toEqual([
      ['spec/design/api.md', 'v3+1'],
      ['spec/design/api.md', 'v3+2'],
      ['spec/new.md', 'v0+1'],
    ]);

    // 티켓 전체 diff(분기점 ↔ 브랜치 최신)
    const td = await svc.diff('alpha', { ticket: tk.key });
    expect(td.files.map((x) => x.path).sort()).toEqual(['spec/design/api.md', 'spec/new.md']);
    expect(td.files.find((x) => x.path === 'spec/new.md')).toMatchObject({
      linesAdded: 1,
      oldContent: '',
    });
    const bf = await svc.file('alpha', { path: 'spec/new.md', ref: tk.key });
    expect(bf.editable).toBe(false); // spec_review이지만 사람 응답 대기가 아니다
    deps.db.update(tickets).set({ status: 'spec_approval' }).where(eq(tickets.id, tk.id)).run();
    expect((await svc.file('alpha', { path: 'spec/new.md', ref: tk.key })).editable).toBe(true);
    await expect(svc.tree('alpha', { ref: 'ALP-99' })).rejects.toMatchObject({ code: 'not_found' });
    await expect(svc.tree('alpha', { ref: '../x' })).rejects.toMatchObject({ code: 'not_found' });
  });

  it('commit이 없는 저장소는 빈 트리', async () => {
    const { svc } = await setup();
    const t = await svc.tree('alpha');
    expect(t).toMatchObject({ headCommit: null, items: [] });
    await expect(svc.file('alpha', { path: 'spec/a.md' })).rejects.toMatchObject({
      code: 'not_found',
    });
  });

  it('HTTP 경로: 검증·오류 코드·원문 내려받기', async () => {
    const { w, commit, svc } = await setup();
    w('spec/a.md', '# A\n<script>x</script>\n');
    commit('docs(spec): a');
    const app = Fastify();
    app.setErrorHandler((e, _req, reply) => {
      const { api } = toApiError(e);
      return reply.code(api.status).send({ error: { code: api.code } });
    });
    registerSpecRoutes(app, svc);
    const get = (url: string) => app.inject({ method: 'GET', url });
    const tree = await get(
      '/projects/alpha/spec/tree?approvalStatus=draft&approvalStatus=approved',
    );
    expect(tree.statusCode).toBe(200);
    expect((await get('/projects/alpha/spec/tree?approvalStatus=bogus')).statusCode).toBe(400);
    const denied = await get('/projects/alpha/spec/file?path=..%2Fetc%2Fpasswd');
    expect([denied.statusCode, denied.json().error.code]).toEqual([400, 'path_denied']);
    expect((await get('/projects/alpha/spec/file?path=spec/none.md')).statusCode).toBe(404);
    const f = await get('/projects/alpha/spec/file?path=spec/a.md&render=1');
    expect(f.json().rendered.html).not.toContain('<script');
    const raw = await get('/projects/alpha/spec/raw?path=spec/a.md');
    expect(raw.headers['content-disposition']).toContain('attachment');
    expect(raw.body).toContain('<script>');
    expect((await get('/projects/alpha/spec/diff?path=spec/a.md&to=abcdef0')).statusCode).toBe(404);
    expect((await get('/projects/alpha/spec/search?q=A')).statusCode).toBe(400);
    expect((await get('/projects/alpha/spec/branches')).json().items).toHaveLength(1);
    expect((await get('/projects/alpha/spec/history?path=spec/a.md')).json().items).toHaveLength(1);
    await app.close();
  });
});
