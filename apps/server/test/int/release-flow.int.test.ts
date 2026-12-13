import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { FakeToolRunner } from '../../src/adapters/deploy/tool-runner.js';
import { SystemGitCli } from '../../src/adapters/git/index.js';
import { FakeSpawner } from '../../src/adapters/process/spawn.js';
import { projects } from '../../src/db/schema/index.js';
import { eq } from 'drizzle-orm';
import {
  getProject,
  finishJob,
  getTicketBranch,
  getRelease,
  getTicket,
  listComments,
  listJobsByTicket,
  setSetting,
  getPendingApproval,
  type JobRow,
} from '../../src/db/repos/index.js';
import type { JobContext, JobResult } from '../../src/engine/job-runner.js';
import { PausedWorktrees, ProjectGitMutex } from '../../src/engine/git/index.js';
import { EventBus } from '../../src/events/bus.js';
import { ReleaseFlow } from '../../src/workflows/release-flow.js';
import { TicketCore } from '../../src/workflows/ticket-core.js';
import { git } from '../harness/bare-repo.js';
import { nullLog, makeKit } from '../harness/queue-kit.js';
import { getTestRoot } from '../harness/test-root.js';

// Step 54: 릴리즈 티켓 생성 → version(태그) → build(보관) → test(승인 요청). TS-REL(빌드). 실제 git, 가짜 명령·도구.

let seq = 0;

async function setup(
  opts: { stack?: 'flutter' | 'android' | 'node' | 'other'; target?: 'none' | 'google_play' } = {},
) {
  const root = path.join(getTestRoot().root, `rel-${++seq}`);
  const dir = path.join(root, 'proj');
  fs.mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.name', 't');
  git(dir, 'config', 'user.email', 't@example.invalid');
  fs.writeFileSync(path.join(dir, 'package.json'), '{\n  "name": "a",\n  "version": "1.2.0"\n}\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'init');
  const kit = await makeKit();
  const p = kit.project('shop');
  kit.h.db
    .update(projects)
    .set({ folderPath: dir, stack: opts.stack ?? 'node' })
    .where(eq(projects.id, p.id))
    .run();
  const dataRoot = path.join(root, 'data');
  fs.mkdirSync(dataRoot, { recursive: true });
  const s = (k: string, v: unknown): void =>
    setSetting(kit.repo, { scope: 'project', projectId: p.id }, k, v);
  s('worktreeRoot', path.join(root, 'wt'));
  s('deploy.buildCommand', 'make dist');
  s('deploy.versionFile', 'package.json');
  s('testCommand', 'npm test');
  if (opts.target) s('deploy.target', opts.target);
  const bus = new EventBus({ now: () => kit.clock.now() });
  const core = new TicketCore({ repo: kit.repo, bus, dataRoot, milestone: 'M4' });
  const spawner = new FakeSpawner();
  const flow = new ReleaseFlow({
    core,
    gitCtx: {
      git: new SystemGitCli(),
      mutex: new ProjectGitMutex(),
      paused: new PausedWorktrees(),
      repo: kit.repo,
    },
    spawner,
    tools: new FakeToolRunner([]),
    dataRoot,
    homeDir: root,
    log: {
      ...nullLog,
      warn: (...a: unknown[]) =>
        console.log(
          'WARN',
          JSON.stringify(a, (_k, v) => (v instanceof Error ? v.message : v)),
        ),
    },
    baseEnv: {},
    sleep: () => Promise.resolve(),
  });
  const ex = flow.executors();
  const run = async (kind: JobRow['kind'], ticketId: string): Promise<JobResult> => {
    const job = listJobsByTicket(kit.repo, ticketId)
      .filter((j) => j.kind === kind)
      .at(-1) as JobRow;
    const ctx = {
      job,
      signal: new AbortController().signal,
      abortKind: () => null,
      portSlot: null,
      registerProcess() {},
      unregisterProcess() {},
      acquireBuildSlot: () => Promise.resolve(() => {}),
    } as JobContext;
    const res = await (ex[kind] as NonNullable<(typeof ex)[typeof kind]>).execute(ctx);
    finishJob(kit.repo, job.id, res.status === 'succeeded' ? 'succeeded' : 'failed');
    flow.hooks().onJobEnded?.(job, res);
    await flow.idle();
    return res;
  };
  return { kit, p, dir, flow, core, spawner, run, dataRoot, s };
}

describe('릴리즈 생성·버전·빌드·시험 (10 3~7절, T-REL-01~04)', { timeout: 60_000 }, () => {
  it('node 프로젝트(target=none): 태그·버전 commit → 빌드 → 시험 → 승인 요청', async () => {
    const e = await setup();
    expect(e.flow.defaultVersionName(getProject(e.kit.repo, e.p.id) as never)).toBe('1.2.1');
    const { ticket } = await e.flow.createReleaseTicket('shop', { versionName: '1.3.0' }, null);
    expect(ticket.type).toBe('release');
    await expect(
      e.flow.createReleaseTicket('shop', { versionName: '1.4.0' }, null),
    ).rejects.toMatchObject({ code: 'release_in_progress' });

    expect(await e.run('version', ticket.id)).toEqual({ status: 'succeeded' });
    let rel = getRelease(e.kit.repo, ticket.id);
    expect(rel?.tagName).toBe('v1.3.0');
    expect(getTicket(e.kit.repo, ticket.id)?.status).toBe('building');
    const wt = getTicketBranch(e.kit.repo, ticket.id)?.worktreePath as string;
    expect(JSON.parse(fs.readFileSync(path.join(wt, 'package.json'), 'utf8')).version).toBe(
      '1.3.0',
    );
    expect(git(wt, 'log', '-1', '--format=%s').trim()).toBe(
      `chore(release): 버전 1.3.0 [${ticket.key}]`,
    );
    expect(git(wt, 'rev-parse', 'v1.3.0^{commit}').trim()).toBe(rel?.tagCommitSha);
    // 기본 브랜치는 건드리지 않고 태그도 원격에 push하지 않는다
    expect(JSON.parse(fs.readFileSync(path.join(e.dir, 'package.json'), 'utf8')).version).toBe(
      '1.2.0',
    );
    expect(rel?.tagPushedAt).toBeNull();

    expect(await e.run('build', ticket.id)).toEqual({ status: 'succeeded' });
    expect(e.spawner.requests.at(-1)?.env['GRADLE_OPTS']).toContain('caching=false');
    expect(e.spawner.requests.at(-1)?.env['ANDROID_KEYSTORE_PASSWORD']).toBeUndefined();
    expect(getTicket(e.kit.repo, ticket.id)?.status).toBe('testing');

    // 다른 티켓의 머지가 기본 브랜치를 앞당겨도 대상 commit은 그대로다(PIN)
    fs.writeFileSync(path.join(e.dir, 'other.txt'), 'x');
    git(e.dir, 'add', '-A');
    git(e.dir, 'commit', '-q', '-m', 'other');
    expect(await e.run('test', ticket.id)).toEqual({ status: 'succeeded' });
    rel = getRelease(e.kit.repo, ticket.id);
    const t = getTicket(e.kit.repo, ticket.id);
    expect(t).toMatchObject({ status: 'release_approval', waitingFor: 'approval' });
    const ap = getPendingApproval(e.kit.repo, ticket.id);
    expect(ap).toMatchObject({
      kind: 'release',
      commitSha: rel?.tagCommitSha,
      versionName: '1.3.0',
    });
  });

  it('빌드 실패는 로그 끝을 코멘트로 남기고 자동 재시도하지 않는다', async () => {
    const e = await setup();
    const { ticket } = await e.flow.createReleaseTicket('shop', { versionName: '1.3.0' }, null);
    await e.run('version', ticket.id);
    e.spawner.push({ stderr: ['BOOM line\n'], exit: { code: 1, signal: null } });
    const r = await e.run('build', ticket.id);
    expect(r).toMatchObject({ status: 'failed', retriesLeft: false });
    const t = getTicket(e.kit.repo, ticket.id);
    expect(t).toMatchObject({ status: 'building', waitingFor: 'action' });
    expect(listComments(e.kit.repo, ticket.id).some((c) => c.body.includes('BOOM line'))).toBe(
      true,
    );
  });

  it('같은 이름의 태그가 있으면 생성을 거부하고, 빈 testCommand는 경고만 낸다', async () => {
    const e = await setup();
    git(e.dir, 'tag', 'v9.9.9');
    await expect(
      e.flow.createReleaseTicket('shop', { versionName: '9.9.9' }, null),
    ).rejects.toMatchObject({ code: 'tag_exists' });
    await expect(
      e.flow.createReleaseTicket('shop', { versionName: 'abc' }, null),
    ).rejects.toMatchObject({ code: 'validation_failed' });
    e.s('testCommand', '');
    const { ticket } = await e.flow.createReleaseTicket('shop', { versionName: '2.0.0' }, null);
    await e.run('version', ticket.id);
    await e.run('build', ticket.id);
    const before = e.spawner.requests.length;
    await e.run('test', ticket.id);
    expect(e.spawner.requests.length).toBe(before);
    const approval = listComments(e.kit.repo, ticket.id).find((c) => c.kind === 'approval_request');
    expect(approval?.body).toContain('시험 명령 없음');
  });

  it('google_play는 BUNDLETOOL_JAR 없으면 사전 점검에서 실패한다', async () => {
    const e = await setup({ stack: 'android', target: 'google_play' });
    e.s('deploy.packageName', 'com.example.shop');
    e.s('deploy.artifactPath', 'app/build/outputs/bundle/release/app-release.aab');
    e.s('deploy.versionFile', 'app/build.gradle.kts');
    const { ticket } = await e.flow.createReleaseTicket(
      'shop',
      {
        versionName: '1.0.0',
        versionCode: 5,
        releaseNotes: { 'ko-KR': '첫 릴리즈' },
        track: 'internal',
      },
      null,
    );
    const r = await e.run('version', ticket.id);
    expect(r).toMatchObject({ status: 'failed' });
    expect((r as { summary: string }).summary).toContain('BUNDLETOOL_JAR');
  });
});
