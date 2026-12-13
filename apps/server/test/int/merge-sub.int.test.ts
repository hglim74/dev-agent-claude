import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { SystemGitCli } from '../../src/adapters/git/index.js';
import {
  PausedWorktrees,
  ProjectGitMutex,
  buildCommitMessage,
  commitWorktree,
  conflictsResolved,
  createTicketWorktree,
  findSubMergeCommit,
  mergeSubIntoParent,
  prepareResolveMerge,
  type GitContext,
} from '../../src/engine/git/index.js';
import { makeKit } from '../harness/queue-kit.js';
import { git } from '../harness/bare-repo.js';
import { getTestRoot } from '../harness/test-root.js';

// Step 45: 09 4.3절·19 4.3절(`merge_sub`)과 5.3절(해결 run 준비) — ERR-PAR-1·2·3의 Git 부분. 실제 git, 원격 없음.

const ID = ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid'];
let seq = 0;

interface Sub {
  key: string;
  id: string;
  wt: string;
}

async function setup() {
  const root = path.join(getTestRoot().root, `ms-${++seq}`);
  const dir = path.join(root, 'proj');
  mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  writeFileSync(path.join(dir, 'README.md'), '# x\n');
  git(dir, 'add', '-A');
  git(dir, ...ID, 'commit', '-q', '-m', 'init');
  git(dir, 'config', 'user.name', 't');
  git(dir, 'config', 'user.email', 't@example.invalid');
  const kit = await makeKit();
  const project = kit.project();
  const ctx: GitContext = {
    git: new SystemGitCli(),
    mutex: new ProjectGitMutex(),
    paused: new PausedWorktrees(),
    repo: kit.repo,
  };
  const wtRoot = path.join(root, 'worktrees');
  const mk = async (key: string, parentKey?: string): Promise<Sub> => {
    const t = kit.ticket(project.id);
    const r = await createTicketWorktree(ctx, {
      projectId: project.id,
      projectDir: dir,
      slug: 'proj',
      worktreeRoot: wtRoot,
      ticketKey: key,
      ticketId: t.id,
      defaultBranch: 'main',
      ...(parentKey ? { parentKey } : {}),
    });
    if (!r.ok) throw new Error(r.message);
    return { key, id: t.id, wt: r.worktreePath };
  };
  const work = async (s: Sub, files: Record<string, string>): Promise<void> => {
    for (const [f, c] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(s.wt, f)), { recursive: true });
      writeFileSync(path.join(s.wt, f), c);
    }
    const c = await commitWorktree(ctx, {
      projectId: project.id,
      worktreePath: s.wt,
      expectedBranch: `ticket/${s.key}`,
      message: `feat(app): ${s.key} [${s.key}]\n\nTicket: ${s.key}\n`,
      ticketId: s.id,
      allowEmpty: true,
    });
    if (!c.ok) throw new Error(c.message);
  };
  const input = (
    parent: Sub,
    child: Sub,
    over: Partial<Parameters<typeof mergeSubIntoParent>[1]> = {},
  ) => ({
    projectId: project.id,
    projectDir: dir,
    parentWorktree: parent.wt,
    parentKey: parent.key,
    parentId: parent.id,
    childKey: child.key,
    childId: child.id,
    message: buildCommitMessage({
      kind: 'merge_sub',
      summary: `${child.key} 머지`,
      ticketKey: child.key,
    }),
    ...over,
  });
  return { dir, ctx, mk, work, input, projectId: project.id };
}

describe('merge_sub 직렬 머지와 재검증 (09 4.3절, ERR-PAR-1~3)', { timeout: 60_000 }, () => {
  it('하위는 상위에서 분기하고(중첩 금지: 기본 브랜치에서 직접 분기하지 않음), 머지는 --no-ff·Ticket trailer를 남긴다', async () => {
    const e = await setup();
    const parent = await e.mk('P-1');
    await e.work(parent, { 'p.txt': 'p\n' });
    const c1 = await e.mk('P-2', 'P-1');
    // 분기점 = 상위 HEAD
    expect(git(e.dir, 'rev-parse', 'ticket/P-2~0').trim()).toBe(
      git(e.dir, 'rev-parse', 'ticket/P-1').trim(),
    );
    await e.work(c1, { 'a.txt': 'a\n' });
    let verified = 0;
    const res = await mergeSubIntoParent(
      e.ctx,
      e.input(parent, c1, {
        runVerify: async () => {
          verified++;
          return { ok: true };
        },
      }),
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    // 분기 후 상위가 바뀌지 않았으므로 재검증 생략
    expect(verified).toBe(0);
    expect(res.verified).toBe(false);
    expect(git(e.dir, 'rev-parse', 'ticket/P-1').trim()).toBe(res.mergeSha);
    expect(
      git(e.dir, 'rev-list', '--parents', '-n', '1', res.mergeSha).trim().split(' '),
    ).toHaveLength(3);
    expect(git(e.dir, 'log', '-1', '--format=%B', res.mergeSha)).toContain('Ticket: P-2');
    // 상위 worktree는 상위 브랜치로 돌아와 있고 깨끗하다
    expect(git(parent.wt, 'symbolic-ref', '--short', 'HEAD').trim()).toBe('ticket/P-1');
    expect(git(parent.wt, 'status', '--porcelain').trim()).toBe('');
    // 기본 브랜치는 바뀌지 않았다
    expect(git(e.dir, 'rev-parse', 'main').trim()).not.toBe(res.mergeSha);
  });

  it('상위가 분기 후 갱신되었으면 합친 결과에서 verifyCommand를 실행한다', async () => {
    const e = await setup();
    const parent = await e.mk('P-1');
    const c1 = await e.mk('P-2', 'P-1');
    const c2 = await e.mk('P-3', 'P-1');
    await e.work(c1, { 'a.txt': 'a\n' });
    await e.work(c2, { 'b.txt': 'b\n' });
    expect((await mergeSubIntoParent(e.ctx, e.input(parent, c1))).ok).toBe(true);
    const seen: boolean[] = [];
    const res = await mergeSubIntoParent(
      e.ctx,
      e.input(parent, c2, {
        runVerify: async (dir) => {
          // 두 하위 티켓의 변경이 모두 들어 있는 트리에서 실행한다
          seen.push(existsSync(path.join(dir, 'a.txt')) && existsSync(path.join(dir, 'b.txt')));
          return { ok: true };
        },
      }),
    );
    expect(res.ok && res.verified).toBe(true);
    expect(seen).toEqual([true]);
  });

  it('ERR-PAR-1: 충돌이면 상위를 원상 복구하고 충돌 파일을 알려 준다 → 해결 run 준비 → 재머지', async () => {
    const e = await setup();
    const parent = await e.mk('P-1');
    const c1 = await e.mk('P-2', 'P-1');
    const c2 = await e.mk('P-3', 'P-1');
    await e.work(c1, { 'shared.txt': 'one\n' });
    await e.work(c2, { 'shared.txt': 'two\n' });
    expect((await mergeSubIntoParent(e.ctx, e.input(parent, c1))).ok).toBe(true);
    const before = git(e.dir, 'rev-parse', 'ticket/P-1').trim();
    const res = await mergeSubIntoParent(e.ctx, e.input(parent, c2));
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.reason).toBe('conflict');
    expect(res.files).toEqual(['shared.txt']);
    // 상위 원상 복구: ref 불변, worktree 깨끗·브랜치 복귀, 진행 중 머지 없음
    expect(git(e.dir, 'rev-parse', 'ticket/P-1').trim()).toBe(before);
    expect(git(parent.wt, 'symbolic-ref', '--short', 'HEAD').trim()).toBe('ticket/P-1');
    expect(git(parent.wt, 'status', '--porcelain').trim()).toBe('');

    // 5.3절 3번: 같은 하위 worktree에서 상위를 --no-commit으로 가져온다
    const prep = await prepareResolveMerge(e.ctx, { worktreePath: c2.wt, targetKey: 'P-1' });
    expect(prep).toEqual({ ok: true, started: true, conflictFiles: ['shared.txt'] });
    // 이어하기: MERGE_HEAD가 있으면 다시 실행하지 않는다
    const again = await prepareResolveMerge(e.ctx, { worktreePath: c2.wt, targetKey: 'P-1' });
    expect(again).toEqual({ ok: true, started: false, conflictFiles: ['shared.txt'] });
    // 충돌 표시가 남아 있으면 해결로 보지 않는다
    const bad = await conflictsResolved(e.ctx, c2.wt);
    expect(bad.ok).toBe(false);
    writeFileSync(path.join(c2.wt, 'shared.txt'), 'one\ntwo\n');
    expect(await conflictsResolved(e.ctx, c2.wt)).toEqual({ ok: true });
    const c = await commitWorktree(e.ctx, {
      projectId: e.projectId,
      ticketId: c2.id,
      worktreePath: c2.wt,
      expectedBranch: 'ticket/P-3',
      message: buildCommitMessage({
        kind: 'merge_parent_into_sub',
        summary: 'x',
        ticketKey: 'P-3',
      }),
      allowEmpty: true,
    });
    expect(c.ok).toBe(true);
    // 해결 commit은 상위를 부모로 가진 머지 commit이다
    expect(git(c2.wt, 'rev-list', '--parents', '-n', '1', 'HEAD').trim().split(' ')).toHaveLength(
      3,
    );
    const res2 = await mergeSubIntoParent(e.ctx, e.input(parent, c2));
    expect(res2.ok).toBe(true);
    expect(readFileSync(path.join(parent.wt, 'shared.txt'), 'utf8')).toBe('one\ntwo\n');
  });

  it('ERR-PAR-2: 충돌 없이 합쳤으나 검증이 실패하면 상위에 반영하지 않고 로그 끝을 돌려 준다', async () => {
    const e = await setup();
    const parent = await e.mk('P-1');
    const c1 = await e.mk('P-2', 'P-1');
    const c2 = await e.mk('P-3', 'P-1');
    await e.work(c1, { 'a.txt': 'a\n' });
    await e.work(c2, { 'b.txt': 'b\n' });
    await mergeSubIntoParent(e.ctx, e.input(parent, c1));
    const before = git(e.dir, 'rev-parse', 'ticket/P-1').trim();
    const res = await mergeSubIntoParent(
      e.ctx,
      e.input(parent, c2, { runVerify: async () => ({ ok: false, logTail: 'FAIL: a+b' }) }),
    );
    expect(res).toMatchObject({ ok: false, reason: 'verify_failed', logTail: 'FAIL: a+b' });
    expect(git(e.dir, 'rev-parse', 'ticket/P-1').trim()).toBe(before);
    expect(git(parent.wt, 'symbolic-ref', '--short', 'HEAD').trim()).toBe('ticket/P-1');
    expect(git(parent.wt, 'status', '--porcelain').trim()).toBe('');
  });

  it('ERR-PAR-3: 머지 commit이 이미 있으면 5단계부터(중복 머지 commit 0건), 진행 중 머지는 되돌리고 처음부터', async () => {
    const e = await setup();
    const parent = await e.mk('P-1');
    const c1 = await e.mk('P-2', 'P-1');
    await e.work(c1, { 'a.txt': 'a\n' });
    const first = await mergeSubIntoParent(e.ctx, e.input(parent, c1));
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    // 상위 ref는 옮겨졌으나 worktree가 detached로 남은 종료 상황
    git(parent.wt, 'switch', '-q', '--detach', 'HEAD');
    const again = await mergeSubIntoParent(e.ctx, e.input(parent, c1));
    expect(again).toMatchObject({ ok: true, resumed: true, mergeSha: first.mergeSha });
    expect(git(parent.wt, 'symbolic-ref', '--short', 'HEAD').trim()).toBe('ticket/P-1');
    const merges = git(e.dir, 'log', '--merges', '--format=%H', 'ticket/P-1').trim().split('\n');
    expect(merges).toHaveLength(1);
    expect(await findSubMergeCommit(e.ctx, e.dir, 'P-1', 'P-2')).toMatchObject({
      sha: first.mergeSha,
    });

    // 머지가 없는 상태에서 충돌 도중 종료: 상위 worktree가 MERGE_HEAD 상태로 남음 → 되돌리고 1단계부터
    const c2 = await e.mk('P-3', 'P-1');
    await e.work(c2, { 'b.txt': 'b\n' });
    await e.work(parent, { 'p.txt': 'p\n' });
    // (상위가 앞서 나갔으므로 c2는 뒤처져 있다) 상위 worktree에서 머지 도중 상태를 만든다
    git(parent.wt, 'switch', '-q', '--detach', 'HEAD');
    git(parent.wt, ...ID, 'merge', '--no-ff', '--no-commit', 'ticket/P-3');
    expect(existsSync(path.join(e.dir, '.git', 'worktrees'))).toBe(true);
    const res = await mergeSubIntoParent(e.ctx, e.input(parent, c2));
    expect(res.ok).toBe(true);
    expect(git(parent.wt, 'status', '--porcelain').trim()).toBe('');
  });

  it('상위 worktree가 깨끗하지 않으면 머지하지 않는다(MC-4와 같은 사전 확인)', async () => {
    const e = await setup();
    const parent = await e.mk('P-1');
    const c1 = await e.mk('P-2', 'P-1');
    await e.work(c1, { 'a.txt': 'a\n' });
    writeFileSync(path.join(parent.wt, 'dirty.txt'), 'x\n');
    const res = await mergeSubIntoParent(e.ctx, e.input(parent, c1));
    expect(res).toMatchObject({ ok: false, reason: 'precondition', files: ['dirty.txt'] });
  });
});
