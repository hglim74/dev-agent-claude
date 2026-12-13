/* eslint-disable @typescript-eslint/no-explicit-any -- 응답을 느슨하게 읽는 시험 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { FakeClock } from '../../src/adapters/host/clock.js';
import { SequentialIdGen } from '../../src/adapters/host/id-gen.js';
import { SystemGitCli } from '../../src/adapters/git/git-cli.js';
import { openDb } from '../../src/db/client.js';
import { runMigrations } from '../../src/db/migrate.js';
import {
  addSpecApproval,
  createProject,
  createTicket,
  enqueueJob,
  getPendingApproval,
  getProject,
  listApprovals,
  listNotifications,
  upsertTicketBranch,
  type RepoDeps,
} from '../../src/db/repos/index.js';
import { jobs, tickets } from '../../src/db/schema/index.js';
import type { ProjectService } from '../../src/workflows/project-service.js';
import {
  createSpecApprovalRequest,
  collectSpecTargets,
} from '../../src/workflows/spec/approval.js';
import { SpecEditService } from '../../src/workflows/spec/edit.js';
import { SpecService } from '../../src/workflows/spec/service.js';
import { getTestRoot } from '../harness/test-root.js';

// Step 43: spec 편집·복원·이름 변경·삭제, 편집 충돌, 외부 수정 감지·동기화, 현재 내용 승인(06 4.3·6.3·10절, 12 8.2·8.3절).

let n = 0;

async function setup(status: string = 'spec_approval', waitingFor: string = 'approval') {
  const root = path.join(getTestRoot().root, `spec-edit-${++n}`);
  const dir = path.join(root, 'repo');
  fs.mkdirSync(dir, { recursive: true });
  const git = (cwd: string, ...a: string[]): string =>
    execFileSync(
      'git',
      ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...a],
      {
        encoding: 'utf8',
      },
    );
  const g = (...a: string[]): string => git(dir, ...a);
  const w = (rel: string, body: string, base = dir): void => {
    fs.mkdirSync(path.dirname(path.join(base, rel)), { recursive: true });
    fs.writeFileSync(path.join(base, rel), body);
  };
  const commit = (msg: string): string => {
    g('add', '-A');
    g('commit', '-q', '-m', msg);
    return g('rev-parse', 'HEAD').trim();
  };
  g('init', '-q', '-b', 'main');
  g('config', 'user.name', 't');
  g('config', 'user.email', 't@example.invalid');
  w('spec/auth.md', '# 인증\n\n로그인 5회\n');
  w('spec/api.md', '# API\n');
  w('docs/install.md', '# 설치\n');
  w('decisions.md', '# 결정\n');
  const c1 = commit('docs(spec): 초기\n\nSpec-Action: write\n');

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
  const ticket = createTicket(deps, {
    projectId: project.id,
    type: 'new_dev',
    title: '새 기능',
    origin: 'admin',
  });
  const wt = path.join(root, 'wt');
  g('worktree', 'add', '-q', '-b', `ticket/${ticket.key}`, wt, 'main');
  upsertTicketBranch(deps, {
    ticketId: ticket.id,
    branchName: `ticket/${ticket.key}`,
    worktreePath: wt,
    baseCommit: c1,
    headCommit: c1,
    state: 'active',
  });
  deps.db
    .update(tickets)
    .set({ status: status as any, waitingFor: waitingFor as any })
    .where(eq(tickets.id, ticket.id))
    .run();

  const projects = { resolve: () => getProject(deps, project.id) } as unknown as ProjectService;
  const ctx = { dataRoot: path.join(root, '.data'), homeDir: os.homedir() };
  const spec = new SpecService({ repo: deps, git: new SystemGitCli(), projects, ctx });
  const edit = new SpecEditService({ repo: deps, git: new SystemGitCli(), projects, spec, ctx });
  const blobOf = (rel: string, cwd = wt): string => git(cwd, 'rev-parse', `HEAD:${rel}`).trim();
  return {
    dir,
    wt,
    g,
    gw: (...a: string[]) => git(wt, ...a),
    w,
    commit,
    deps,
    project,
    ticket,
    spec,
    edit,
    blobOf,
    c1,
  };
}

const buf = (s: string): Buffer => Buffer.from(s, 'utf8');

describe('spec 웹 편집 (Step 43)', () => {
  it('저장 1회가 commit 1개이고 기존 승인 요청을 만료해 새 요청을 만든다', async () => {
    const s = await setup();
    const t = await collectSpecTargets(new SystemGitCli(), s.wt, 'main');
    const old = createSpecApprovalRequest(s.deps, s.ticket, {
      commitSha: t.commitSha,
      targets: t.targets,
    });
    const base = s.blobOf('spec/auth.md');
    s.w('spec/auth.md', '# 인증\n\n로그인 3회\n', s.wt);
    s.gw('add', '-A');
    s.gw('commit', '-q', '-m', 'wip');
    const base2 = s.blobOf('spec/auth.md');
    expect(base2).not.toBe(base);

    const res = await s.edit.editFile(
      s.ticket.key,
      { path: 'spec/auth.md', baseBlobSha: base2, summary: '잠금 횟수 4회로 변경' },
      buf('# 인증\n\n로그인 4회\n'),
    );
    expect(res.blobSha).toBe(s.blobOf('spec/auth.md'));
    expect(res.expiredApprovalId).toBe(old.id);
    expect(res.newApprovalId).not.toBeNull();
    expect(res.version).toMatch(/^v\d+\+\d+$/);
    const msg = s.gw('log', '-1', '--format=%B');
    expect(msg).toContain(`docs(spec): 잠금 횟수 4회로 변경 [${s.ticket.key}]`);
    expect(msg).toContain(`Ticket: ${s.ticket.key}`);
    expect(msg).toContain('Spec-Action: edit');
    expect(s.gw('rev-list', '--count', 'main..HEAD').trim()).toBe('2');
    expect(s.gw('status', '--porcelain').trim()).toBe('');
    const pending = getPendingApproval(s.deps, s.ticket.id)!;
    expect(pending.id).toBe(res.newApprovalId);
    expect(pending.commitSha).toBe(res.commitSha);
    expect(listApprovals(s.deps, s.ticket.id).find((a) => a.id === old.id)!.state).toBe('expired');
  });

  it('기준 blob이 다르면 edit_conflict와 현재 내용을 돌려주고 파일을 바꾸지 않는다', async () => {
    const s = await setup();
    await expect(
      s.edit.editFile(
        s.ticket.key,
        { path: 'spec/auth.md', baseBlobSha: 'a'.repeat(40), summary: '변경' },
        buf('# 인증\n내 내용\n'),
      ),
    ).rejects.toMatchObject({
      code: 'edit_conflict',
      current: {
        path: 'spec/auth.md',
        blobSha: s.blobOf('spec/auth.md'),
        content: '# 인증\n\n로그인 5회\n',
      },
    });
    expect(fs.readFileSync(path.join(s.wt, 'spec/auth.md'), 'utf8')).toBe('# 인증\n\n로그인 5회\n');
    // 새 파일은 base=null이어야 하고 이미 있으면 충돌이다
    await expect(
      s.edit.editFile(
        s.ticket.key,
        { path: 'spec/auth.md', baseBlobSha: null, summary: '새 파일' },
        buf('x'),
      ),
    ).rejects.toMatchObject({ code: 'edit_conflict' });
    const r = await s.edit.editFile(
      s.ticket.key,
      { path: 'spec/new/doc.md', baseBlobSha: null, summary: '새 문서' },
      buf('# 새\n'),
    );
    expect(fs.readFileSync(path.join(s.wt, 'spec/new/doc.md'), 'utf8')).toBe('# 새\n');
    expect(r.newApprovalId).not.toBeNull();
  });

  it('편집 불가 상태·잘못된 경로·미커밋 변경·머지 중·크기를 거부한다', async () => {
    const s = await setup();
    const base = s.blobOf('spec/auth.md');
    const input = { path: 'spec/auth.md', baseBlobSha: base, summary: '변경' };
    await expect(
      s.edit.editFile(s.ticket.key, { ...input, path: '../x.md' }, buf('x')),
    ).rejects.toMatchObject({
      code: 'path_denied',
    });
    await expect(
      s.edit.editFile(s.ticket.key, { ...input, path: 'src/a.md' }, buf('x')),
    ).rejects.toMatchObject({
      code: 'path_denied',
    });
    await expect(
      s.edit.editFile(s.ticket.key, { ...input, path: 'decisions.md' }, buf('x')),
    ).rejects.toMatchObject({
      code: 'not_editable',
    });
    await expect(
      s.edit.editFile(s.ticket.key, { ...input, summary: ' ' }, buf('x')),
    ).rejects.toMatchObject({
      code: 'validation_failed',
    });
    await expect(
      s.edit.editFile(s.ticket.key, { ...input, summary: '가'.repeat(61) }, buf('x')),
    ).rejects.toMatchObject({ code: 'validation_failed' });
    await expect(
      s.edit.editFile(s.ticket.key, input, Buffer.alloc(1024 * 1024 + 1, 97)),
    ).rejects.toMatchObject({ code: 'file_too_large' });
    await expect(s.edit.editFile(s.ticket.key, input, buf('a\0b'))).rejects.toMatchObject({
      code: 'validation_failed',
    });
    await expect(
      s.edit.editFile(s.ticket.key, input, buf('# 인증\n\n로그인 5회\n')),
    ).rejects.toMatchObject({
      code: 'nothing_to_commit',
    });
    expect(s.gw('status', '--porcelain').trim()).toBe('');

    // 미커밋 변경
    s.w('spec/auth.md', '# 손댐\n', s.wt);
    await expect(s.edit.editFile(s.ticket.key, input, buf('# 새\n'))).rejects.toMatchObject({
      code: 'dirty_worktree',
    });
    s.gw('checkout', '--', 'spec/auth.md');

    // 하위 티켓 머지 중
    const job = enqueueJob(s.deps, {
      projectId: s.project.id,
      ticketId: s.ticket.id,
      kind: 'merge_sub',
      resource: 'other',
    });
    s.deps.db.update(jobs).set({ state: 'running' }).where(eq(jobs.id, job.id)).run();
    await expect(s.edit.editFile(s.ticket.key, input, buf('# 새\n'))).rejects.toMatchObject({
      code: 'not_editable',
      message: expect.stringContaining('하위 티켓 머지 중'),
    });
    s.deps.db.update(jobs).set({ state: 'succeeded' }).where(eq(jobs.id, job.id)).run();

    // 상태가 planning이면 편집 불가, 가이드는 spec_approval에서 편집 가능
    s.deps.db
      .update(tickets)
      .set({ status: 'planning', waitingFor: 'none' })
      .where(eq(tickets.id, s.ticket.id))
      .run();
    await expect(s.edit.editFile(s.ticket.key, input, buf('# 새\n'))).rejects.toMatchObject({
      code: 'not_editable',
    });
    s.deps.db
      .update(tickets)
      .set({ status: 'spec_writing', waitingFor: 'answer' })
      .where(eq(tickets.id, s.ticket.id))
      .run();
    const ok = await s.edit.editFile(s.ticket.key, input, buf('# 인증\n\n응답 대기 중 편집\n'));
    expect(ok.newApprovalId).toBeNull(); // spec_approval이 아니면 승인 요청을 만들지 않는다
  });

  it('이름 변경·삭제는 spec 안의 .md만, 중복 이름은 path_exists', async () => {
    const s = await setup();
    const ren = await s.edit.renameFile(s.ticket.key, {
      from: 'spec/api.md',
      to: 'spec/design/api.md',
      baseBlobSha: s.blobOf('spec/api.md'),
      summary: 'API 문서 이동',
    });
    expect(fs.existsSync(path.join(s.wt, 'spec/api.md'))).toBe(false);
    expect(fs.existsSync(path.join(s.wt, 'spec/design/api.md'))).toBe(true);
    expect(ren.blobSha).not.toBeNull();
    await expect(
      s.edit.renameFile(s.ticket.key, {
        from: 'spec/auth.md',
        to: 'spec/design/api.md',
        baseBlobSha: s.blobOf('spec/auth.md'),
        summary: '충돌',
      }),
    ).rejects.toMatchObject({ code: 'path_exists' });
    await expect(
      s.edit.renameFile(s.ticket.key, {
        from: 'spec/auth.md',
        to: 'src/auth.md',
        baseBlobSha: s.blobOf('spec/auth.md'),
        summary: '밖으로',
      }),
    ).rejects.toMatchObject({ code: 'path_denied' });
    await expect(
      s.edit.deleteFile(s.ticket.key, {
        path: 'spec/auth.md',
        baseBlobSha: 'b'.repeat(40),
        summary: '삭제',
      }),
    ).rejects.toMatchObject({ code: 'edit_conflict' });
    const del = await s.edit.deleteFile(s.ticket.key, {
      path: 'spec/auth.md',
      baseBlobSha: s.blobOf('spec/auth.md'),
      summary: '인증 문서 삭제',
    });
    expect(del.blobSha).toBeNull();
    expect(fs.existsSync(path.join(s.wt, 'spec/auth.md'))).toBe(false);
    await expect(
      s.edit.deleteFile(s.ticket.key, {
        path: 'docs/install.md',
        baseBlobSha: null,
        summary: '삭제',
      }),
    ).rejects.toMatchObject({ code: 'not_editable' });
  });

  it('이전 버전 복원은 새 개정을 만들고 Restore-From을 남기며 삭제된 문서도 되살린다', async () => {
    const s = await setup();
    const before = s.blobOf('spec/auth.md');
    await s.edit.editFile(
      s.ticket.key,
      { path: 'spec/auth.md', baseBlobSha: before, summary: '변경' },
      buf('# 인증\n\n로그인 3회\n'),
    );
    const cur = s.blobOf('spec/auth.md');
    const r = await s.edit.restore(s.ticket.key, {
      path: 'spec/auth.md',
      fromCommitSha: s.c1,
      baseBlobSha: cur,
      summary: '초기 버전으로 복원',
    });
    expect(s.blobOf('spec/auth.md')).toBe(before);
    expect(r.blobSha).toBe(before);
    const msg = s.gw('log', '-1', '--format=%B');
    expect(msg).toContain('Spec-Action: restore');
    expect(msg).toContain(`Restore-From: ${s.c1}`);
    expect(s.gw('rev-list', '--count', 'main..HEAD').trim()).toBe('2'); // 이력을 지우지 않는다

    // 삭제 → 삭제 개정을 골라 되살림
    const del = await s.edit.deleteFile(s.ticket.key, {
      path: 'spec/auth.md',
      baseBlobSha: before,
      summary: '삭제',
    });
    const back = await s.edit.restore(s.ticket.key, {
      path: 'spec/auth.md',
      fromCommitSha: del.commitSha,
      baseBlobSha: null,
      summary: '되살림',
    });
    expect(back.blobSha).toBe(before);
    await expect(
      s.edit.restore(s.ticket.key, {
        path: 'spec/auth.md',
        fromCommitSha: 'f'.repeat(40),
        baseBlobSha: before,
        summary: 'x',
      }),
    ).rejects.toMatchObject({ code: 'commit_not_found' });
    await expect(
      s.edit.restore(s.ticket.key, {
        path: 'spec/auth.md',
        fromCommitSha: 'zz',
        baseBlobSha: before,
        summary: 'x',
      }),
    ).rejects.toMatchObject({ code: 'commit_not_found' });
  });
});

describe('외부 수정 감지·동기화 (Step 43)', () => {
  it('첫 동기화는 기준만 잡고, 이후 외부 commit을 개정으로 등록하며 승인을 draft로 돌린다', async () => {
    const s = await setup();
    const authBlob = s.blobOf('spec/auth.md', s.dir);
    addSpecApproval(s.deps, {
      projectId: s.project.id,
      path: 'spec/auth.md',
      blobSha: authBlob,
      commitSha: s.c1,
      basis: 'manual',
    });
    expect(
      (await s.spec.tree('alpha')).items.find((d) => d.path === 'spec/auth.md')!.approvalStatus,
    ).toBe('approved');

    const first = await s.edit.sync('alpha');
    expect(first).toMatchObject({ newRevisionCount: 0, rebuilt: false, syncError: null });
    expect(getProject(s.deps, s.project.id)!.lastSyncedCommit).toBe(s.c1);

    s.w('spec/auth.md', '# 인증\n\n외부에서 수정\n');
    const c2 = s.commit('손으로 수정');
    const second = await s.edit.sync('alpha');
    expect(second.newRevisionCount).toBe(1);
    expect(getProject(s.deps, s.project.id)!.lastSyncedCommit).toBe(c2);
    expect(
      (await s.spec.tree('alpha')).items.find((d) => d.path === 'spec/auth.md')!.approvalStatus,
    ).toBe('draft');
    expect(s.edit.liveApprovalCount(s.project.id, 'spec/auth.md')).toBe(0);
    const info = await s.edit.commitInfo('alpha', c2.slice(0, 8));
    expect(info.commit).toMatchObject({
      sha: c2,
      origin: 'external',
      ticketKey: null,
      onDefaultBranch: true,
    });
    expect(info.revisions.map((r) => r.path)).toEqual(['spec/auth.md']);
    const again = await s.edit.sync('alpha');
    expect(again.newRevisionCount).toBe(0);
    const notes = listNotifications(s.deps).filter((x) => x.event === 'external_change');
    expect(notes).toHaveLength(1);

    // Ticket trailer가 유효하면 티켓에 연결한다
    s.w('spec/api.md', '# API\n변경\n');
    const c3 = s.commit(
      `docs(spec): 트레일러 있음\n\nTicket: ${s.ticket.key}\nSpec-Action: write\n`,
    );
    await s.edit.sync('alpha');
    const info3 = await s.edit.commitInfo('alpha', c3);
    expect(info3.commit.ticketKey).toBe(s.ticket.key);
    expect(info3.commit.linkSource).toBe('trailer');
  });

  it('미커밋 변경을 알리고 "외부 변경 commit"은 기본 브랜치·선택 파일·요약을 지킨다', async () => {
    const s = await setup();
    await s.edit.sync('alpha');
    s.w('spec/auth.md', '# 인증\n미커밋\n');
    s.w('docs/install.md', '# 설치\n미커밋\n');
    const r = await s.edit.sync('alpha');
    expect(r.uncommitted.sort()).toEqual(['docs/install.md', 'spec/auth.md']);
    await expect(
      s.edit.externalCommit('alpha', { paths: ['spec/api.md'], summary: '없음' }),
    ).rejects.toMatchObject({ code: 'nothing_to_commit' });
    await expect(
      s.edit.externalCommit('alpha', { paths: ['../etc/passwd'], summary: 'x' }),
    ).rejects.toMatchObject({ code: 'path_denied' });
    const res = await s.edit.externalCommit('alpha', {
      paths: ['spec/auth.md'],
      summary: '외부 변경 반영',
    });
    const msg = s.g('log', '-1', '--format=%B');
    expect(msg).toContain('docs(spec): 외부 변경 반영');
    expect(msg).toContain('Spec-Action: external');
    expect(msg).not.toContain('Ticket:');
    expect(s.g('status', '--porcelain').trim()).toBe('M docs/install.md'); // 선택하지 않은 파일은 그대로
    expect((await s.edit.sync('alpha')).newRevisionCount).toBe(0);
    expect((await s.edit.commitInfo('alpha', res.commitSha)).commit.origin).toBe('external');

    s.g('checkout', '-q', '-b', 'other');
    s.w('spec/auth.md', '# 인증\n또\n');
    await expect(
      s.edit.externalCommit('alpha', { paths: ['spec/auth.md'], summary: 'x' }),
    ).rejects.toMatchObject({ code: 'not_default_branch' });
  });

  it('이력이 다시 쓰이면 색인을 재구성하고 blob이 같은 승인은 유지한다', async () => {
    const s = await setup();
    await s.edit.sync('alpha');
    addSpecApproval(s.deps, {
      projectId: s.project.id,
      path: 'spec/api.md',
      blobSha: s.blobOf('spec/api.md', s.dir),
      commitSha: s.c1,
      basis: 'manual',
    });
    s.g('commit', '-q', '--amend', '-m', 'docs(spec): 다시 씀');
    const r = await s.edit.sync('alpha');
    expect(r.rebuilt).toBe(true);
    expect(s.edit.liveApprovalCount(s.project.id, 'spec/api.md')).toBe(1);
  });

  it('"현재 내용 승인"은 draft만, 대상이 바뀌면 stale_target, 개정 중이면 in_ticket_review', async () => {
    const s = await setup();
    const blob = s.blobOf('spec/auth.md', s.dir);
    await expect(
      s.edit.approveCurrent('alpha', { path: 'spec/auth.md', blobSha: 'c'.repeat(40) }, null),
    ).rejects.toMatchObject({ code: 'stale_target' });
    await expect(
      s.edit.approveCurrent('alpha', { path: 'decisions.md', blobSha: blob }, null),
    ).rejects.toMatchObject({ code: 'validation_failed' });

    // 티켓 브랜치가 이 문서를 개정 중이면 거부
    s.w('spec/auth.md', '# 인증\n\n개정\n', s.wt);
    s.gw('add', '-A');
    s.gw('commit', '-q', '-m', 'docs(spec): 개정');
    await expect(
      s.edit.approveCurrent('alpha', { path: 'spec/auth.md', blobSha: blob }, null),
    ).rejects.toMatchObject({ code: 'in_ticket_review' });
    s.deps.db
      .update(tickets)
      .set({ status: 'done', waitingFor: 'none', resolution: 'completed' })
      .where(eq(tickets.id, s.ticket.id))
      .run();

    const doc = await s.edit.approveCurrent('alpha', { path: 'spec/auth.md', blobSha: blob }, null);
    expect(doc.approvalStatus).toBe('approved');
    await expect(
      s.edit.approveCurrent('alpha', { path: 'spec/auth.md', blobSha: blob }, null),
    ).rejects.toMatchObject({ code: 'already_approved' });
  });

  it('commit 조회·티켓 연결: 접두어 7자 이상, 없음·이미 연결됨 오류', async () => {
    const s = await setup();
    await s.edit.sync('alpha');
    s.w('spec/api.md', '# API\n외부\n');
    const c = s.commit('손으로 수정');
    await s.edit.sync('alpha');
    await expect(s.edit.commitInfo('alpha', 'abc')).rejects.toMatchObject({
      code: 'commit_not_found',
    });
    await expect(s.edit.commitInfo('alpha', 'deadbeefdead')).rejects.toMatchObject({
      code: 'commit_not_found',
    });
    const linked = await s.edit.linkCommit('alpha', c.slice(0, 10), s.ticket.key);
    expect(linked).toMatchObject({ ticketKey: s.ticket.key, linkSource: 'manual' });
    await expect(s.edit.linkCommit('alpha', c, s.ticket.key)).rejects.toMatchObject({
      code: 'already_linked',
    });
    await expect(s.edit.linkCommit('alpha', s.c1, 'NOPE-1')).rejects.toMatchObject({
      code: 'not_found',
    });
  });
});
