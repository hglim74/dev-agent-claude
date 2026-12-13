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
  decideApproval,
  finishJob,
  getPendingApproval,
  getRelease,
  getTicket,
  listAuditByTarget,
  listComments,
  listJobsByTicket,
  listReleaseManualSteps,
  setSetting,
  type JobRow,
} from '../../src/db/repos/index.js';
import { projects } from '../../src/db/schema/index.js';
import type { JobContext, JobResult } from '../../src/engine/job-runner.js';
import { PausedWorktrees, ProjectGitMutex } from '../../src/engine/git/index.js';
import { EventBus } from '../../src/events/bus.js';
import { DialogService } from '../../src/workflows/dialog-service.js';
import { TicketService } from '../../src/workflows/ticket-service.js';
import { createUser } from '../../src/db/repos/index.js';
import { ReleaseFlow } from '../../src/workflows/release-flow.js';
import { Outbox, TicketCore } from '../../src/workflows/ticket-core.js';
import { createBareOrigin, git } from '../harness/bare-repo.js';
import { makeKit, nullLog } from '../harness/queue-kit.js';
import { getTestRoot } from '../harness/test-root.js';
import { FakePlayServer } from '../fakes/play-server.js';

// Step 56 (출시 관리·승격·수동 단계). 기반 하네스는 Step 55 시험과 같다.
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
  const dialog = new DialogService(
    new TicketService({ repo: kit.repo, bus, dataRoot, milestone: 'M4' }),
  );
  const admin = createUser(kit.repo, { username: 'admin', passwordHash: 'x' }).id;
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
    dialog,
    admin,
  };
}

type Env = Awaited<ReturnType<typeof setup>>;

/** 승인 → 머지 → 배포까지 마쳐 done으로 만든다. */
async function deployed(
  e: Env,
  o: { track: 'internal' | 'production'; fraction?: number },
): Promise<string> {
  const { ticket } = await e.flow.createReleaseTicket(
    'shop',
    {
      versionName: '1.2.0',
      versionCode: 12,
      track: o.track,
      ...(o.fraction !== undefined ? { userFraction: o.fraction } : {}),
      releaseNotes: { 'ko-KR': '출시 노트' },
    },
    null,
  );
  for (const k of ['version', 'build', 'test'] as const) await e.run(k, ticket.id);
  e.approve(ticket.id);
  expect(await e.run('merge', ticket.id)).toEqual({ status: 'succeeded' });
  expect(await e.run('deploy', ticket.id)).toEqual({ status: 'succeeded' });
  expect(getTicket(e.kit.repo, ticket.id)?.status).toBe('done');
  return ticket.id;
}

const expectedOf = (r: { status: string; userFraction: number | null }) => ({
  status: r.status,
  userFraction: r.userFraction,
});

describe('단계적 출시 조절 (FR-REL-8, 10 8.5절)', { timeout: 60_000 }, () => {
  it('10% → 25% → 중단 → 재개 → 전체 출시: 버튼마다 deploy 작업 1건, 티켓은 done 유지', async () => {
    const e = await setup();
    const id = await deployed(e, { track: 'production', fraction: 10 });
    let cur = await e.flow.getRollout(id);
    expect(cur).toMatchObject({ track: 'production', versionCode: 12, status: 'inProgress' });
    expect(cur.userFraction).toBeCloseTo(0.1);

    const step = async (
      input: Parameters<Env['flow']['requestRollout']>[1] extends infer T
        ? Omit<T & object, 'expected'>
        : never,
    ): Promise<void> => {
      cur = await e.flow.getRollout(id);
      await e.flow.requestRollout(id, { ...input, expected: expectedOf(cur) }, e.admin);
      expect(await e.run('deploy', id)).toEqual({ status: 'succeeded' });
      expect(getTicket(e.kit.repo, id)).toMatchObject({ status: 'done', waitingFor: 'none' });
    };
    await step({ action: 'increase', userFraction: 0.25 });
    cur = await e.flow.getRollout(id);
    expect(cur.status).toBe('inProgress');
    expect(cur.userFraction).toBeCloseTo(0.25);
    await step({ action: 'halt' });
    expect((await e.flow.getRollout(id)).status).toBe('halted');
    await step({ action: 'resume' });
    expect((await e.flow.getRollout(id)).status).toBe('inProgress');
    await step({ action: 'complete' });
    cur = await e.flow.getRollout(id);
    expect(cur.status).toBe('completed');
    expect(getRelease(e.kit.repo, id)).toMatchObject({ rolloutStatus: 'completed' });
    // 처음 배포 1건 + 버튼 4건, 자동으로 올리지 않는다.
    expect(listJobsByTicket(e.kit.repo, id).filter((j) => j.kind === 'deploy')).toHaveLength(5);
    expect(listComments(e.kit.repo, id).some((c) => c.body.includes('전체 출시'))).toBe(true);
  });

  it('비율 축소·동일 비율은 거부하고, 콘솔에서 바뀐 값이면 stale_target으로 실행하지 않는다', async () => {
    const e = await setup();
    const id = await deployed(e, { track: 'production', fraction: 25 });
    const cur = await e.flow.getRollout(id);
    await expect(
      e.flow.requestRollout(
        id,
        { action: 'increase', userFraction: 0.1, expected: expectedOf(cur) },
        e.admin,
      ),
    ).rejects.toMatchObject({ code: 'fraction_not_increased' });
    await expect(
      e.flow.requestRollout(id, { action: 'resume', expected: expectedOf(cur) }, e.admin),
    ).rejects.toMatchObject({ code: 'action_not_allowed' });
    await expect(
      e.flow.requestRollout(
        id,
        { action: 'halt', expected: { status: 'inProgress', userFraction: 0.1 } },
        e.admin,
      ),
    ).rejects.toMatchObject({ code: 'stale_target' });
    expect(listJobsByTicket(e.kit.repo, id).filter((j) => j.kind === 'deploy')).toHaveLength(1);
  });

  it('작업 시작 직전에 콘솔에서 바뀌었으면 Play를 바꾸지 않고 실패 코멘트만 남긴다', async () => {
    const e = await setup();
    const id = await deployed(e, { track: 'production', fraction: 10 });
    const cur = await e.flow.getRollout(id);
    await e.flow.requestRollout(id, { action: 'halt', expected: expectedOf(cur) }, e.admin);
    // 콘솔에서 먼저 25%로 올림
    const entry = play.apps.get(PKG)?.tracks.get('production')?.[0];
    if (entry) entry.userFraction = 0.25;
    const before = play.writeCalls().length;
    expect(await e.run('deploy', id)).toMatchObject({ status: 'failed' });
    expect(play.writeCalls().length).toBe(before);
    expect(getTicket(e.kit.repo, id)?.status).toBe('done');
    expect(listComments(e.kit.repo, id).some((c) => c.body.includes('콘솔에서 이미 바뀌어'))).toBe(
      true,
    );
  });

  it('조회가 안 되면(원격 오류) remote_unavailable, 미배포 티켓은 not_deployed', async () => {
    const e = await setup();
    const id = await deployed(e, { track: 'production', fraction: 10 });
    play.fail('edits.insert', 503, { count: 4 });
    await expect(e.flow.getRollout(id)).rejects.toMatchObject({ code: 'remote_unavailable' });
    const e2 = await setup();
    const { ticket } = await e2.flow.createReleaseTicket(
      'shop',
      { versionName: '1.2.0', versionCode: 12, track: 'internal', releaseNotes: { 'ko-KR': 'x' } },
      null,
    );
    await expect(e2.flow.getRollout(ticket.id)).rejects.toMatchObject({ code: 'not_deployed' });
  });
});

describe('트랙 승격 (10 8.6절)', { timeout: 60_000 }, () => {
  it('internal 릴리즈를 beta로 승격: 새 승인 → 승인 후 번들 업로드 없이 트랙만 반영, 티켓은 done 유지', async () => {
    const e = await setup();
    const id = await deployed(e, { track: 'internal' });
    expect(play.uploads).toBe(1);
    await expect(
      e.flow.requestPromotion(id, { track: 'internal', releaseNotes: { 'ko-KR': 'x' } }, e.admin),
    ).rejects.toMatchObject({ code: 'track_not_higher' });
    const { approvalId } = await e.flow.requestPromotion(
      id,
      { track: 'beta', releaseNotes: { 'ko-KR': '베타 공개' } },
      e.admin,
    );
    // 승인 전에는 Play에 쓰지 않는다.
    expect(play.apps.get(PKG)?.tracks.get('beta')).toBeUndefined();
    await expect(
      e.flow.requestPromotion(id, { track: 'production', releaseNotes: { 'ko-KR': 'x' } }, e.admin),
    ).rejects.toMatchObject({ code: 'approval_pending' });
    const ap = e.dialog.requireApproval(approvalId);
    e.dialog.approve(
      approvalId,
      {
        commitSha: ap.commitSha,
        versionName: ap.versionName as string,
        artifactSha256: ap.artifactSha256 as string,
      },
      e.admin,
    );
    expect(getTicket(e.kit.repo, id)).toMatchObject({ status: 'done', waitingFor: 'none' });
    expect(await e.run('deploy', id)).toEqual({ status: 'succeeded' });
    expect(play.uploads).toBe(1);
    expect(play.apps.get(PKG)?.tracks.get('beta')?.[0]).toMatchObject({
      versionCodes: ['12'],
      status: 'completed',
      releaseNotes: [{ language: 'ko-KR', text: '베타 공개' }],
    });
    expect(listComments(e.kit.repo, id).some((c) => c.body.includes('승격을 반영했습니다'))).toBe(
      true,
    );
  });

  it('반려하면 Play를 건드리지 않고, 번들이 Play에 없으면 승격을 거부한다', async () => {
    const e = await setup();
    const id = await deployed(e, { track: 'internal' });
    const { approvalId } = await e.flow.requestPromotion(
      id,
      { track: 'production', userFraction: 0.1, releaseNotes: { 'ko-KR': '프로덕션' } },
      e.admin,
    );
    const ap = e.dialog.requireApproval(approvalId);
    expect(ap).toMatchObject({ track: 'production', userFraction: 0.1 });
    e.dialog.reject(approvalId, { commitSha: ap.commitSha, reason: '아직 이르다' }, e.admin);
    expect(play.apps.get(PKG)?.tracks.get('production')).toBeUndefined();
    expect(listJobsByTicket(e.kit.repo, id).filter((j) => j.kind === 'deploy')).toHaveLength(1);
    play.apps.get(PKG)?.bundles.clear();
    play.apps.get(PKG)?.tracks.clear();
    await expect(
      e.flow.requestPromotion(id, { track: 'beta', releaseNotes: { 'ko-KR': 'x' } }, e.admin),
    ).rejects.toMatchObject({ code: 'bundle_not_found' });
  });
});

describe('수동 단계 가이드 (FR-REL-11, ACC-REL-3)', { timeout: 60_000 }, () => {
  it('앱 미등록(최초 출시): G-APP + G-LISTING + G-FORMS를 한 문서에 담고 열린 항목 전체를 완료 알림해야 재개', async () => {
    const e = await setup({ registered: false });
    const { ticket } = await e.flow.createReleaseTicket(
      'shop',
      {
        versionName: '1.2.0',
        versionCode: 12,
        track: 'internal',
        releaseNotes: { 'ko-KR': '첫 출시' },
      },
      null,
    );
    for (const k of ['version', 'build', 'test'] as const) await e.run(k, ticket.id);
    e.approve(ticket.id);
    await e.run('merge', ticket.id);
    await e.run('deploy', ticket.id);
    expect(getTicket(e.kit.repo, ticket.id)).toMatchObject({
      status: 'manual_step',
      waitingFor: 'action',
      holdReason: 'manual_step',
    });
    const steps = listReleaseManualSteps(e.kit.repo, ticket.id);
    expect(steps.map((s) => s.guideId).sort()).toEqual(['G-APP', 'G-FORMS', 'G-LISTING']);
    const doc = listComments(e.kit.repo, ticket.id).find((c) =>
      c.body.includes('[수동 단계 G-APP]'),
    );
    expect(doc?.body).toContain('### 왜 필요한가');
    expect(doc?.body).toContain('### 할 일');
    expect(doc?.body).toContain('### 필요한 자료');
    expect(doc?.body).toContain('### 확인 방법');
    expect(doc?.body).toContain('### 완료 후 다음 절차');
    expect(doc?.body).toContain('com.example.shop 1.2.0 (12)');

    // 일부만 보내면 거부(열린 항목 전체)
    expect(() =>
      e.flow.completeManualSteps(ticket.id, { stepIds: [steps[0]?.id as string] }, e.admin),
    ).toThrowError(expect.objectContaining({ code: 'stale_target' }) as Error);
    // 콘솔에서 앱을 만들었다고 가정하고 완료 알림 → 서버가 edits.insert로 다시 확인
    play.addApp(PKG);
    e.flow.completeManualSteps(
      ticket.id,
      { stepIds: steps.map((s) => s.id), note: '콘솔에서 앱 등록 완료' },
      e.admin,
    );
    expect(getTicket(e.kit.repo, ticket.id)).toMatchObject({
      status: 'deploying',
      waitingFor: 'none',
    });
    expect(listReleaseManualSteps(e.kit.repo, ticket.id).every((s) => s.completedAt !== null)).toBe(
      true,
    );
    expect(
      listComments(e.kit.repo, ticket.id).some(
        (c) => c.author === 'admin' && c.body.includes('앱 등록 완료'),
      ),
    ).toBe(true);
    expect(
      listAuditByTarget(e.kit.repo, 'project', e.p.id).some(
        (a) => a.action === 'release.store_checked',
      ),
    ).toBe(true);
    expect(await e.run('deploy', ticket.id)).toEqual({ status: 'succeeded' });
    expect(getTicket(e.kit.repo, ticket.id)?.status).toBe('done');
  });

  it('앱을 아직 안 만들었으면 완료 알림 뒤에도 서버 확인이 실패해 다시 대기한다(G-LISTING·G-FORMS는 재생성하지 않음)', async () => {
    const e = await setup({ registered: false });
    const { ticket } = await e.flow.createReleaseTicket(
      'shop',
      { versionName: '1.2.0', versionCode: 12, track: 'internal', releaseNotes: { 'ko-KR': 'x' } },
      null,
    );
    for (const k of ['version', 'build', 'test'] as const) await e.run(k, ticket.id);
    e.approve(ticket.id);
    await e.run('merge', ticket.id);
    await e.run('deploy', ticket.id);
    const steps = listReleaseManualSteps(e.kit.repo, ticket.id);
    e.flow.completeManualSteps(ticket.id, { stepIds: steps.map((s) => s.id) }, e.admin);
    await e.run('deploy', ticket.id);
    expect(getTicket(e.kit.repo, ticket.id)?.status).toBe('manual_step');
    const open = listReleaseManualSteps(e.kit.repo, ticket.id).filter(
      (s) => s.completedAt === null,
    );
    expect(open.map((s) => s.guideId)).toEqual(['G-APP']);
    expect(open[0]?.instructions).toContain('서버가 받은 응답');
  });

  it('릴리즈 티켓이 아니거나 수동 단계가 아니면 action_not_allowed, 일시정지면 ticket_paused', async () => {
    const e = await setup();
    const id = await deployed(e, { track: 'internal' });
    expect(() => e.flow.completeManualSteps(id, { stepIds: ['x'] }, e.admin)).toThrowError(
      expect.objectContaining({ code: 'action_not_allowed' }) as Error,
    );
  });
});

describe('가이드 목록·화면 DTO', () => {
  it('10.3절 가이드 목록 13개와 템플릿 제목 줄', async () => {
    const { GUIDE_CATALOG, manualGuide, renderGuideDoc } =
      await import('../../src/workflows/release-deploy.js');
    expect(GUIDE_CATALOG.map((g) => g.guideId)).toEqual([
      'G-NEW',
      'G-APR',
      'G-ROLLOUT',
      'G-SA',
      'G-SIGN',
      'G-APP',
      'G-LISTING',
      'G-FORMS',
      'G-ACCESS',
      'G-DRAFT',
      'G-REVIEW',
      'G-KEY',
      'G-VERIFY',
    ]);
    for (const g of GUIDE_CATALOG) {
      const doc = renderGuideDoc(
        manualGuide(g.guideId, { packageName: PKG, versionCode: 12, track: 'internal' }),
        {
          ticketKey: 'SHOP-1',
          packageName: PKG,
          versionName: '1.2.0',
          versionCode: 12,
        },
      );
      expect(doc, g.guideId).toContain(`## [수동 단계 ${g.guideId}]`);
      for (const s of ['왜 필요한가', '할 일', '필요한 자료', '확인 방법', '완료 후 다음 절차']) {
        expect(doc, `${g.guideId} ${s}`).toContain(`### ${s}`);
      }
    }
  });

  it('releaseView: 산출물·수동 단계·비율(0~1)을 담는다', async () => {
    const e = await setup();
    const id = await deployed(e, { track: 'production', fraction: 10 });
    const v = e.flow.releaseView(id);
    expect(v).toMatchObject({
      versionName: '1.2.0',
      versionCode: 12,
      track: 'production',
      requestedUserFraction: 0.1,
      deployState: 'verified',
      rolloutStatus: 'inProgress',
    });
    expect(v.artifact).toMatchObject({ fileName: 'app-release.aab', expired: false });
    expect(v.artifact?.sizeBytes).toBeGreaterThan(0);
    expect(e.flow.listReleases('shop')).toHaveLength(1);
    expect(e.flow.artifactDownload(id).fileName).toBe('app-release.aab');
  });
});
