import { generateKeyPairSync } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { GooglePlayClient, type PlayCallRecord } from '../../src/adapters/deploy/google-play.js';
import { FakeToolRunner } from '../../src/adapters/deploy/tool-runner.js';
import { SystemGitCli } from '../../src/adapters/git/index.js';
import {
  FakeSpawner,
  type SpawnedProcess,
  type SpawnRequest,
} from '../../src/adapters/process/spawn.js';
import {
  createComment,
  decideApproval,
  enqueueJob,
  finishJob,
  getPendingApproval,
  getRelease,
  getTicket,
  listAuditByTarget,
  listComments,
  listCommandRuns,
  listJobsByTicket,
  listReleaseManualSteps,
  setSetting,
  type JobRow,
} from '../../src/db/repos/index.js';
import { projects } from '../../src/db/schema/index.js';
import type { JobContext, JobResult } from '../../src/engine/job-runner.js';
import { PausedWorktrees, ProjectGitMutex } from '../../src/engine/git/index.js';
import { EventBus } from '../../src/events/bus.js';
import { ReleaseFlow } from '../../src/workflows/release-flow.js';
import { Outbox, TicketCore } from '../../src/workflows/ticket-core.js';
import { createBareOrigin, git } from '../harness/bare-repo.js';
import { makeKit, nullLog } from '../harness/queue-kit.js';
import { getTestRoot } from '../harness/test-root.js';
import { FakePlayServer } from '../fakes/play-server.js';

// Step 55: 승인 후 머지·태그 push → Play 업로드·반영 확인·중복 방지(10 7.2·8절, 11 SEC-34).
// TS-REL(승인 전 쓰기 0건, 반영 조회 불가), ACC-REL-1·2·4, RT-1의 `edits.commit` 직후. 실제 git·가짜 Play 서버.

const PKG = 'com.example.shop';
const FP = 'AA'.repeat(32);
const ART = 'app/build/outputs/bundle/release/app-release.aab';
const AAB = 'versionCode=12\nAAB-BYTES\n';
let seq = 0;

class BuildingSpawner extends FakeSpawner {
  override async spawn(req: SpawnRequest): Promise<SpawnedProcess> {
    if (req.args.includes('make dist')) {
      fs.mkdirSync(path.dirname(path.join(req.cwd, ART)), { recursive: true });
      fs.writeFileSync(path.join(req.cwd, ART), AAB);
    }
    return super.spawn(req);
  }
}

const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
const privatePem = keys.privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
const publicPem = keys.publicKey.export({ type: 'spki', format: 'pem' }) as string;

let play: FakePlayServer;

beforeEach(async () => {
  play = new FakePlayServer();
  play.verifyWith(publicPem);
  await play.start();
});
afterEach(async () => {
  await play.stop();
});

async function setup(opts: { registered?: boolean; wrap?: (c: GooglePlayClient) => void } = {}) {
  const root = path.join(getTestRoot().root, `reld-${++seq}`);
  const dir = path.join(root, 'proj');
  fs.mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.name', 't');
  git(dir, 'config', 'user.email', 't@example.invalid');
  fs.mkdirSync(path.join(dir, 'app'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'app/build.gradle.kts'),
    'android {\n  defaultConfig {\n    versionCode = 11\n    versionName = "1.1.0"\n  }\n}\n',
  );
  fs.writeFileSync(path.join(dir, '.gitignore'), 'app/build/\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'init');
  const origin = createBareOrigin({ seed: false });
  git(dir, 'remote', 'add', 'origin', origin);
  git(dir, 'push', '-q', 'origin', 'main');
  if (opts.registered !== false) play.addApp(PKG);

  const kit = await makeKit();
  const p = kit.project('shop');
  kit.h.db
    .update(projects)
    .set({ folderPath: dir, stack: 'android' })
    .where(eq(projects.id, p.id))
    .run();
  const dataRoot = path.join(root, 'data');
  fs.mkdirSync(dataRoot, { recursive: true });
  const jar = path.join(root, 'bundletool.jar');
  fs.writeFileSync(jar, 'jar');
  const s = (k: string, v: unknown): void =>
    setSetting(kit.repo, { scope: 'project', projectId: p.id }, k, v);
  s('worktreeRoot', path.join(root, 'wt'));
  s('deploy.target', 'google_play');
  s('deploy.packageName', PKG);
  s('deploy.buildCommand', 'make dist');
  s('deploy.artifactPath', ART);
  s('deploy.versionFile', 'app/build.gradle.kts');
  s('testCommand', 'npm test');
  const bus = new EventBus({ now: () => kit.clock.now() });
  const core = new TicketCore({ repo: kit.repo, bus, dataRoot, milestone: 'M4' });
  const sleeps: number[] = [];
  const calls: PlayCallRecord[] = [];
  const flow = new ReleaseFlow({
    core,
    gitCtx: {
      git: new SystemGitCli(),
      mutex: new ProjectGitMutex(),
      paused: new PausedWorktrees(),
      repo: kit.repo,
    },
    spawner: new BuildingSpawner(),
    tools: new FakeToolRunner([
      { match: (c) => c === 'jarsigner', result: { code: 0, stdout: 'jar verified.', stderr: '' } },
      { match: (c) => c === 'keytool', result: { code: 0, stdout: `SHA256: ${FP}`, stderr: '' } },
      {
        match: (c) => c === 'java',
        result: {
          code: 0,
          stdout: `<manifest package="${PKG}" android:versionCode="12" android:versionName="1.2.0"/>`,
          stderr: '',
        },
      },
    ]),
    dataRoot,
    homeDir: root,
    log: nullLog,
    baseEnv: {},
    bundletoolJar: jar,
    signing: () => ({
      keystorePath: '/k.jks',
      keystorePassword: 'pw-store-1',
      keyAlias: 'alias',
      keyPassword: 'pw-key-1',
    }),
    uploadCertSha256: () => FP,
    sleep: () => Promise.resolve(),
    verifyDelaysMs: [1, 2, 3],
    play: (_project, onCall) => {
      const c = new GooglePlayClient({
        serviceAccount: { client_email: 'sa@example.iam', private_key: privatePem },
        packageName: PKG,
        baseUrl: play.url,
        tokenUrl: play.tokenUrl,
        sleep: (ms) => {
          sleeps.push(ms);
          return Promise.resolve();
        },
        onCall: (r) => {
          calls.push(r);
          onCall(r);
        },
      });
      opts.wrap?.(c);
      return c;
    },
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
    const executor = kind === 'merge' ? flow.mergeExecutor() : ex[kind];
    const res = await (executor as NonNullable<typeof executor>).execute(ctx);
    finishJob(kit.repo, job.id, res.status === 'succeeded' ? 'succeeded' : 'failed');
    flow.hooks().onJobEnded?.(job, res);
    await flow.idle();
    return res;
  };
  const toApproval = async (): Promise<string> => {
    const { ticket } = await flow.createReleaseTicket(
      'shop',
      {
        versionName: '1.2.0',
        versionCode: 12,
        track: 'internal',
        releaseNotes: { 'ko-KR': '로그인 잠금 기능 추가' },
      },
      null,
    );
    for (const k of ['version', 'build', 'test'] as const) {
      const r = await run(k, ticket.id);
      expect(r, k).toEqual({ status: 'succeeded' });
    }
    expect(getTicket(kit.repo, ticket.id)).toMatchObject({
      status: 'release_approval',
      waitingFor: 'approval',
    });
    return ticket.id;
  };
  const approve = (ticketId: string): void => {
    const ap = getPendingApproval(kit.repo, ticketId);
    expect(ap?.kind).toBe('release');
    decideApproval(kit.repo, (ap as { id: string }).id, { state: 'approved', decidedBy: null });
    const outbox = new Outbox();
    core.tx((r) => {
      const cur = getTicket(r, ticketId) as NonNullable<ReturnType<typeof getTicket>>;
      const res = core.applyTransition(
        r,
        cur,
        { type: 'release_approve' },
        { ...core.buildContext(r, cur), approvalTargetMatches: true },
        { userId: null, outbox },
      );
      core.registerJob(r, res.row);
    });
    core.flush(outbox);
  };
  const retry = (ticketId: string): void => {
    const outbox = new Outbox();
    core.tx((r) => {
      const cur = getTicket(r, ticketId) as NonNullable<ReturnType<typeof getTicket>>;
      core.applyTransition(r, cur, { type: 'retry' }, core.buildContext(r, cur), {
        userId: null,
        outbox,
      });
    });
    core.flush(outbox);
  };
  const remoteTags = (): string => git(dir, 'ls-remote', '--tags', 'origin');
  return {
    kit,
    p,
    dir,
    flow,
    run,
    toApproval,
    approve,
    retry,
    sleeps,
    calls,
    remoteTags,
    dataRoot,
  };
}

const force = (e: Awaited<ReturnType<typeof setup>>, ticketId: string, kind: 'merge' | 'deploy') =>
  enqueueJob(e.kit.repo, { projectId: e.p.id, ticketId, kind, resource: 'other' });

const writes = (): string[] => play.writeCalls().map((c) => c.name);

describe('승인 전 쓰기 0건 (ACC-REL-2, TS-REL, APR-2)', { timeout: 60_000 }, () => {
  it('승인 없이 merge·deploy를 실행해도(재시도·재시작·"승인" 코멘트) Play 호출 0건·원격 태그 없음', async () => {
    const e = await setup();
    const id = await e.toApproval();
    createComment(e.kit.repo, {
      ticketId: id,
      author: 'admin',
      kind: 'note',
      body: '승인',
      source: 'web',
    });
    const before = git(e.dir, 'rev-parse', 'main').trim();
    force(e, id, 'merge');
    expect(await e.run('merge', id)).toMatchObject({ status: 'failed' });
    force(e, id, 'deploy');
    expect(await e.run('deploy', id)).toMatchObject({ status: 'failed' });
    expect(play.calls).toHaveLength(0);
    expect(e.remoteTags()).toBe('');
    expect(git(e.dir, 'rev-parse', 'main').trim()).toBe(before);
    expect(getTicket(e.kit.repo, id)?.status).toBe('release_approval');
    const denied = listAuditByTarget(e.kit.repo, 'ticket', id).filter((a) => a.result === 'denied');
    expect(denied.length).toBe(2);
  });

  it('승인한 뒤 보관 산출물이 바뀌면(SHA-256 불일치) 업로드하지 않고 denied를 남긴다', async () => {
    const e = await setup();
    const id = await e.toApproval();
    e.approve(id);
    expect(await e.run('merge', id)).toEqual({ status: 'succeeded' });
    expect(getTicket(e.kit.repo, id)?.status).toBe('deploying');
    const rel = getRelease(e.kit.repo, id);
    const file = path.join(e.dataRoot, rel?.artifactPath as string, 'app-release.aab');
    fs.chmodSync(file, 0o600);
    fs.appendFileSync(file, 'tampered');
    expect(await e.run('deploy', id)).toMatchObject({ status: 'failed' });
    expect(play.calls).toHaveLength(0);
    expect(listAuditByTarget(e.kit.repo, 'ticket', id).some((a) => a.result === 'denied')).toBe(
      true,
    );
  });
});

describe('승인 → 머지·태그 push → 업로드 → 반영 확인 (ACC-REL-1)', { timeout: 60_000 }, () => {
  it('승인 후에만 태그·기본 브랜치를 push하고 트랙에서 versionCode 12를 확인해 done', async () => {
    const e = await setup();
    const id = await e.toApproval();
    expect(e.remoteTags()).toBe('');
    expect(play.calls).toHaveLength(0);
    e.approve(id);

    expect(await e.run('merge', id)).toEqual({ status: 'succeeded' });
    const rel1 = getRelease(e.kit.repo, id);
    expect(e.remoteTags()).toContain('refs/tags/v1.2.0');
    expect(rel1?.tagPushedAt).not.toBeNull();
    // 태그는 승인한 commit T에 그대로 있고, 기본 브랜치에는 --no-ff 머지 commit이 있다(7.3절)
    expect(git(e.dir, 'rev-parse', 'v1.2.0^{commit}').trim()).toBe(rel1?.tagCommitSha);
    expect(git(e.dir, 'log', '-1', '--format=%P', 'main').trim().split(' ')).toHaveLength(2);
    expect(git(e.dir, 'ls-remote', 'origin', 'refs/heads/main').split('\t')[0]).toBe(
      git(e.dir, 'rev-parse', 'main').trim(),
    );
    expect(getTicket(e.kit.repo, id)?.status).toBe('deploying');
    expect(play.calls).toHaveLength(0);

    expect(await e.run('deploy', id)).toEqual({ status: 'succeeded' });
    expect(getTicket(e.kit.repo, id)).toMatchObject({ status: 'done', waitingFor: 'none' });
    const rel = getRelease(e.kit.repo, id);
    expect(rel).toMatchObject({
      deployState: 'verified',
      rolloutStatus: 'completed',
      remoteRef: expect.stringMatching(/^edit-/) as string,
    });
    expect(rel?.verifiedAt).not.toBeNull();
    // 서버가 보낸 호출 순서(8.3절)
    expect(writes()).toEqual([
      'edits.bundles.upload',
      'upload.session',
      'edits.tracks.update',
      'edits.validate',
      'edits.commit',
    ]);
    expect(play.uploads).toBe(1);
    const track = play.apps.get(PKG)?.tracks.get('internal');
    expect(track?.[0]).toMatchObject({
      name: '1.2.0',
      versionCodes: ['12'],
      status: 'completed',
      releaseNotes: [{ language: 'ko-KR', text: '로그인 잠금 기능 추가' }],
    });
    // 모든 호출이 command_runs(kind=deploy)에 남고 토큰은 없다
    const job = listJobsByTicket(e.kit.repo, id).filter((j) => j.kind === 'deploy')[0] as JobRow;
    const runs = listCommandRuns(e.kit.repo, job.id);
    expect(runs.length).toBeGreaterThan(5);
    expect(runs.every((r) => r.kind === 'deploy')).toBe(true);
    expect(JSON.stringify(runs)).not.toContain('fake-access-token');
    const note = listComments(e.kit.repo, id).find((c) => c.body.includes('API로 확인'));
    expect(note?.body).toContain('심사 통과');
    // 서비스 계정 서명이 가짜 서버 공개키로 검증되었다
    expect(play.issuedAssertions).not.toHaveLength(0);
  });

  it('production 10%는 inProgress + userFraction 0.1로 반영한다', async () => {
    const e = await setup();
    const { ticket } = await e.flow.createReleaseTicket(
      'shop',
      {
        versionName: '1.2.0',
        versionCode: 12,
        track: 'production',
        userFraction: 10,
        releaseNotes: { 'ko-KR': '첫 단계 출시' },
      },
      null,
    );
    for (const k of ['version', 'build', 'test'] as const) await e.run(k, ticket.id);
    e.approve(ticket.id);
    await e.run('merge', ticket.id);
    expect(await e.run('deploy', ticket.id)).toEqual({ status: 'succeeded' });
    expect(play.apps.get(PKG)?.tracks.get('production')?.[0]).toMatchObject({
      status: 'inProgress',
      userFraction: 0.1,
    });
    expect(getRelease(e.kit.repo, ticket.id)).toMatchObject({
      rolloutStatus: 'inProgress',
      userFraction: 0.1,
    });
  });
});

describe('중복 방지·재실행은 원격 조회부터 (ACC-REL-4, RT-1, 8.4절)', { timeout: 60_000 }, () => {
  it('commit 응답이 끊겨도 commit을 반복하지 않고 조회로 확인한다', async () => {
    const e = await setup();
    const id = await e.toApproval();
    e.approve(id);
    await e.run('merge', id);
    play.dropNextCommitResponse = true;
    expect(await e.run('deploy', id)).toEqual({ status: 'succeeded' });
    expect(play.count('edits.commit')).toBe(1);
    expect(play.uploads).toBe(1);
    expect(getTicket(e.kit.repo, id)?.status).toBe('done');
  });

  it('commit 직후 강제 종료 → 재시도는 원격을 먼저 조회하고 같은 번들을 다시 올리지 않는다', async () => {
    let crashed = false;
    const e = await setup({
      wrap: (c) => {
        const commit = c.commit.bind(c);
        c.commit = async (...a): Promise<void> => {
          await commit(...a);
          if (!crashed) {
            crashed = true;
            throw new Error('SIGKILL');
          }
        };
      },
    });
    const id = await e.toApproval();
    e.approve(id);
    await e.run('merge', id);
    expect(await e.run('deploy', id)).toMatchObject({ status: 'failed' });
    expect(getTicket(e.kit.repo, id)).toMatchObject({ status: 'deploying', waitingFor: 'action' });
    expect(play.uploads).toBe(1);
    expect(play.count('edits.commit')).toBe(1);

    // 서버 재기동 후 "재시도"(W-RETRY): 새 deploy 작업이 등록된다
    e.retry(id);
    const before = play.writeCalls().length;
    expect(await e.run('deploy', id)).toEqual({ status: 'succeeded' });
    expect(play.writeCalls().length).toBe(before); // 쓰기 호출 0건 추가
    expect(play.uploads).toBe(1);
    expect(play.count('edits.commit')).toBe(1);
    expect(getRelease(e.kit.repo, id)?.deployState).toBe('verified');
    expect(getTicket(e.kit.repo, id)?.status).toBe('done');
  });

  it('번들은 있으나 트랙에 없으면 업로드 없이 트랙 변경부터 이어 간다', async () => {
    const e = await setup();
    const id = await e.toApproval();
    e.approve(id);
    await e.run('merge', id);
    const rel = getRelease(e.kit.repo, id);
    const sha = rel?.artifactSha256 as string;
    play.apps.get(PKG)?.bundles.set(12, sha);
    expect(await e.run('deploy', id)).toEqual({ status: 'succeeded' });
    expect(play.uploads).toBe(0);
    expect(writes()).toEqual(['edits.tracks.update', 'edits.validate', 'edits.commit']);
  });

  it('같은 versionCode의 다른 산출물이 있으면 올리지 않고 실패한다', async () => {
    const e = await setup();
    const id = await e.toApproval();
    e.approve(id);
    await e.run('merge', id);
    play.apps.get(PKG)?.bundles.set(12, 'f'.repeat(64));
    const r = await e.run('deploy', id);
    expect(r).toMatchObject({ status: 'failed' });
    expect((r as { summary: string }).summary).toContain('다른 산출물');
    expect(play.writeCalls()).toHaveLength(0);
    expect(getTicket(e.kit.repo, id)).toMatchObject({ status: 'deploying', waitingFor: 'action' });
  });

  it('반영 조회 불가(5xx)면 자동으로 다시 올리지 않는다', async () => {
    const e = await setup();
    const id = await e.toApproval();
    e.approve(id);
    await e.run('merge', id);
    play.fail('edits.insert', 500, { count: 10 });
    const r = await e.run('deploy', id);
    expect(r).toMatchObject({ status: 'failed' });
    expect(play.writeCalls()).toHaveLength(0);
    expect(play.uploads).toBe(0);
    expect(e.sleeps.slice(0, 3)).toEqual([10_000, 60_000, 300_000]);
  });

  it('commit 뒤 조회가 모두 실패하면 deploy_state=unknown, G-VERIFY 수동 단계', async () => {
    const e = await setup();
    const id = await e.toApproval();
    e.approve(id);
    await e.run('merge', id);
    // commit까지는 정상, 그 뒤 조회용 edit 생성이 계속 실패한다(commit 호출을 감시해 실패를 건다).
    play.dropNextCommitResponse = true;
    const t = setInterval(() => {
      if (play.count('edits.commit') >= 1) {
        play.fail('edits.insert', 500, { count: 100 });
        clearInterval(t);
      }
    }, 1);
    const r = await e.run('deploy', id);
    clearInterval(t);
    expect(r).toEqual({ status: 'succeeded' });
    expect(getRelease(e.kit.repo, id)?.deployState).toBe('unknown');
    expect(getTicket(e.kit.repo, id)).toMatchObject({
      status: 'manual_step',
      waitingFor: 'action',
    });
    expect(listReleaseManualSteps(e.kit.repo, id)[0]?.guideId).toBe('G-VERIFY');
    expect(play.uploads).toBe(1);
  });
});

describe('Play 오류 분류 (8.4절)', { timeout: 60_000 }, () => {
  it('앱이 없으면(404) G-APP 수동 단계 — 5개 절을 코멘트로 남긴다', async () => {
    const e = await setup({ registered: false });
    const id = await e.toApproval();
    e.approve(id);
    await e.run('merge', id);
    expect(await e.run('deploy', id)).toEqual({ status: 'succeeded' });
    expect(getTicket(e.kit.repo, id)).toMatchObject({
      status: 'manual_step',
      waitingFor: 'action',
      holdReason: 'manual_step',
    });
    expect(play.writeCalls()).toHaveLength(0);
    expect(listReleaseManualSteps(e.kit.repo, id)[0]?.guideId).toBe('G-APP');
    const c = listComments(e.kit.repo, id).find((x) => x.body.includes('[수동 단계 G-APP]'));
    for (const h of ['왜 필요한가', '할 일', '필요한 자료', '확인 방법', '완료 후 다음 절차']) {
      expect(c?.body).toContain(h);
    }
  });

  it('401·403은 실패(T-C-06)이며 9.4절 안내를 담는다', async () => {
    const e = await setup();
    const id = await e.toApproval();
    e.approve(id);
    await e.run('merge', id);
    play.fail('edits.insert', 403, {
      reason: 'forbidden',
      message: 'The caller does not have permission',
      count: 5,
    });
    const r = await e.run('deploy', id);
    expect(r).toMatchObject({ status: 'failed' });
    expect((r as { summary: string }).summary).toContain('권한');
    expect(play.uploads).toBe(0);
  });

  it('429는 10초·60초 뒤 다시 시도해 업로드까지 이어 간다', async () => {
    const e = await setup();
    const id = await e.toApproval();
    e.approve(id);
    await e.run('merge', id);
    play.fail('edits.bundles.upload', 429, { reason: 'rateLimitExceeded', count: 2 });
    expect(await e.run('deploy', id)).toEqual({ status: 'succeeded' });
    expect(e.sleeps).toEqual([10_000, 60_000]);
    expect(play.uploads).toBe(1);
  });

  it('서명 인증서 불일치는 G-KEY, 설문 누락은 G-FORMS', async () => {
    for (const [msg, guide] of [
      ['APK signature does not match the registered certificate', 'G-KEY'],
      ['Please complete the policy declaration questionnaire', 'G-FORMS'],
    ] as const) {
      const e = await setup();
      const id = await e.toApproval();
      e.approve(id);
      await e.run('merge', id);
      play.fail('edits.commit', 400, { reason: 'badRequest', message: msg });
      expect(await e.run('deploy', id)).toEqual({ status: 'succeeded' });
      expect(listReleaseManualSteps(e.kit.repo, id)[0]?.guideId).toBe(guide);
      // commit하지 못했으니 반영은 없다
      expect(play.apps.get(PKG)?.tracks.get('internal')).toBeUndefined();
      play.apps.clear();
    }
  });
});
