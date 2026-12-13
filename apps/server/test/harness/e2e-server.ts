import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Clock, TimerHandle } from '../../src/adapters/host/clock.js';
import { UlidGen } from '../../src/adapters/host/id-gen.js';
import { FakeNotifier } from '../../src/adapters/host/sd-notify.js';
import { FsDeleter } from '../../src/adapters/host/delete.js';
import { FakeDiskProbe } from '../../src/adapters/host/disk-probe.js';
import { FakeRootdClient } from '../../src/adapters/host/rootd-client.js';
import { FakeLockProbe } from '../../src/adapters/process/flock.js';
import { FakeOpenPaths } from '../../src/cleanup/proc-open.js';
import { GB, MS_DAY } from '../../src/cleanup/types.js';
import { HttpSlackSender } from '../../src/adapters/notify/index.js';
import type { ServerEnv } from '../../src/config/index.js';
import {
  createApproval,
  createComment,
  createDecisionRequest,
  createProject,
  createRelease,
  createReleaseManualStep,
  createTicket,
  enqueueJob,
  createAiSession,
  finishRun,
  startRun,
  getTicket,
  updateTicket,
  setSetting,
  recordCommit,
  upsertTicketBranch,
} from '../../src/db/repos/index.js';
import { SystemGitCli } from '../../src/adapters/git/git-cli.js';
import {
  collectSpecTargets,
  createSpecApprovalRequest,
} from '../../src/workflows/spec/approval.js';
import { Masker, collectServerEnvSecrets } from '../../src/config/index.js';
import { createAdminAccount } from '../../src/http/auth/account.js';
import { totpCode } from '../../src/http/auth/totp.js';
import { NoopSupervisor } from '../../src/lifecycle.js';
import { startServer } from '../../src/main.js';
import { FakeSlackServer } from '../fakes/slack-server.js';
import { createTestHome, sanitizeEnv } from './env-guard.js';
import { createTempSystemRepo } from './system-repo.js';
import { assertFakeBinaries, prependFakeBin } from './fakes-guard.js';

// E2E·`npm run dev:fake`용 시험 서버 진입점(17 2.4·3.1절).
// 실제 `claude`·`gh`·Slack·푸시는 호출하지 않는다(NB-1~3). 임시 루트 `/tmp/devserver-e2e-<난수>/` 또는
// `E2E_ROOT` 아래에만 쓰고, 화면에 필요한 상태는 제어 서버(`E2E_CTL_PORT`, loopback)로 만든다.
// 운영 빌드 산출물(`dist`)에는 포함하지 않는다(NB-4: tsconfig.build.json이 test/를 제외).

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '../../../..');
const PORT = Number(process.env.E2E_PORT ?? 8721);
const CTL_PORT = Number(process.env.E2E_CTL_PORT ?? PORT + 1);
const ADMIN_USER = 'admin';
const ADMIN_PASSWORD = 'e2e-correct-horse-staple-9';
const MASTER_KEY = Buffer.alloc(32, 9);

/** TOTP 재사용 차단(같은 30초 구간은 한 번만)을 피하려고 시험이 시계를 30초씩 앞으로 돌린다. */
class SkewClock implements Clock {
  private offset = 0;
  now(): number {
    return Date.now() + this.offset;
  }
  skew(ms: number): void {
    this.offset += ms;
  }
  setTimer(fn: () => void, ms: number): TimerHandle {
    const t = setTimeout(fn, ms);
    return { cancel: () => clearTimeout(t) };
  }
  sleep(ms: number): Promise<void> {
    return new Promise((r) => setTimeout(r, ms));
  }
}

function readBody(req: http.IncomingMessage): Promise<Record<string, any>> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
      } catch {
        resolve({});
      }
    });
  });
}

async function main(): Promise<void> {
  const realHome = os.homedir(); // sanitizeEnv가 HOME을 바꾸기 전에 읽는다
  if (process.env.E2E_ROOT) fs.mkdirSync(process.env.E2E_ROOT, { recursive: true });
  const root = fs.realpathSync(
    process.env.E2E_ROOT ?? fs.mkdtempSync(path.join(fs.realpathSync('/tmp'), 'devserver-e2e-')),
  );
  const home = createTestHome(root);
  sanitizeEnv(process.env, home); // NB-2
  prependFakeBin(process.env); // NB-3
  assertFakeBinaries(process.env);
  const origin = `http://127.0.0.1:${PORT}`;
  const env: ServerEnv = {
    PORT,
    DATA_ROOT: path.join(root, 'data'),
    PUBLIC_ORIGIN: origin,
    CLIENT_IP_HEADER: 'x-forwarded-for',
    LOG_LEVEL: 'warn',
    SESSION_SECRET: Buffer.alloc(32, 7).toString('base64'),
    VAPID_PUBLIC_KEY: 'pub',
    VAPID_PRIVATE_KEY: 'priv',
    VAPID_SUBJECT: 'mailto:e2e@example.test',
    SYSTEM_REPO_PATH: createTempSystemRepo(root, [
      REPO_ROOT,
      path.join(realHome, 'apps', 'devserver'),
    ]),
  };

  // 디스크 정리(20절): 실제 디스크·호스트 경로와 무관하게 임시 루트의 가짜 환경만 쓴다(NB-5·6).
  fs.writeFileSync(path.join(root, 'mountinfo'), '1 0 0:1 / / rw - ext4 /dev/x rw\n');
  fs.mkdirSync(path.join(root, 'tmp'), { recursive: true });
  const disk = new FakeDiskProbe(30 * GB);
  const slack = new FakeSlackServer();
  await slack.start();
  const clock = new SkewClock();
  const ids = new UlidGen(clock);
  const server = await startServer({
    env,
    port: PORT,
    clock,
    ids,
    notifier: new FakeNotifier(),
    watchdogMs: null,
    supervisor: new NoopSupervisor(),
    masterKey: MASTER_KEY,
    milestone: 'M4',
    homeDir: home,
    releaseDir: path.join(home, 'apps', 'devserver'),
    lockProbe: new FakeLockProbe(),
    cleanup: {
      env: {
        tmpDirs: [path.join(root, 'tmp')],
        mountinfoPath: path.join(root, 'mountinfo'),
        procRoot: path.join(root, 'proc'),
        hostRoots: [],
        reserveBytes: 1024,
      },
      disk,
      deleter: new FsDeleter(),
      rootd: new FakeRootdClient(),
      openPaths: new FakeOpenPaths(),
    },
    notify: {
      autoStart: true,
      slack: new HttpSlackSender(
        { botToken: 'xoxb-e2e-token', channel: 'C-E2E' },
        { apiBase: `${slack.url}/api`, timeoutMs: 2_000 },
      ),
    },
  });
  // 실제 엔진은 AI 출력·코멘트를 쓰기 전에 마스킹한다(SEC-32). 시드도 같은 마스커를 거치되 `raw: true`는 예외로 둔다.
  const masker = new Masker(collectServerEnvSecrets(env));
  const repo = { db: server.db.db, clock, ids };
  await createAdminAccount(repo, { username: ADMIN_USER, password: ADMIN_PASSWORD });
  // Slack 발송은 기본 꺼짐(notify.slack=false)이므로 시험 서버에서만 켠다(ACC-SLK).
  setSetting(repo, { scope: 'global' }, 'notify.slack', true);

  // 관리자 TOTP를 서버 안에서 미리 등록한다(화면 로그인은 코드 단계부터 시작).
  const secret = await enrollTotp(server.app, origin, clock);

  const projectsDir = path.join(root, 'projects');
  fs.mkdirSync(projectsDir, { recursive: true });
  const comment = (ticketId: string, projectId: string, c: Parameters<typeof createComment>[1]) => {
    const made = createComment(repo, c).comment;
    server.bus.publish({
      type: 'comment.created',
      projectId,
      ticketId,
      data: { commentId: made.id, kind: c.kind },
    });
    return made;
  };
  const touch = (t: ReturnType<typeof getTicket> & object) =>
    server.bus.publish({
      type: 'ticket.updated',
      projectId: t.projectId,
      ticketId: t.id,
      data: { status: t.status, waitingFor: t.waitingFor, holdReason: t.holdReason },
    });
  const need = (key: string) => {
    const t = server.db.sqlite
      .prepare('SELECT id FROM tickets WHERE lower(key) = lower(?)')
      .get(key) as { id: string } | undefined;
    if (!t) throw new Error(`티켓 없음: ${key}`);
    return getTicket(repo, t.id)!;
  };

  const actions: Record<string, (b: Record<string, any>) => unknown | Promise<unknown>> = {
    state: () => ({ origin, username: ADMIN_USER, password: ADMIN_PASSWORD, root }),
    /** 다음 30초 구간의 TOTP 코드를 돌려준다(시계를 앞으로 돌림). */
    totp: () => {
      clock.skew(30_000);
      return { code: totpCode(secret, clock.now()), secret };
    },
    project: (b) => {
      const dir = path.join(projectsDir, String(b.slug));
      fs.mkdirSync(dir, { recursive: true });
      const p = createProject(repo, {
        slug: b.slug,
        ticketPrefix: b.prefix,
        name: b.name ?? b.slug,
        stack: b.stack ?? 'node',
        folderPath: dir,
        status: b.status ?? 'active',
        createdVia: 'onboarding',
      });
      return { id: p.id, slug: p.slug };
    },
    ticket: (b) => {
      const p = server.db.sqlite
        .prepare('SELECT id FROM projects WHERE slug = ?')
        .get(b.project) as { id: string } | undefined;
      if (!p) throw new Error(`프로젝트 없음: ${b.project}`);
      let t = createTicket(repo, {
        projectId: p.id,
        type: b.type ?? 'issue',
        title: b.title,
        description: b.description ?? '',
        priority: b.priority ?? 'medium',
        origin: 'admin',
      });
      if (b.status || b.waitingFor) {
        t = updateTicket(repo, t.id, {
          ...(b.status ? { status: b.status } : {}),
          ...(b.waitingFor ? { waitingFor: b.waitingFor } : {}),
          ...(b.status === 'done'
            ? { resolution: 'completed' as const, completedAt: clock.now() }
            : b.status === 'canceled'
              ? { resolution: 'canceled' as const, completedAt: clock.now() }
              : {}),
        });
      }
      touch(t);
      return { key: t.key, id: t.id };
    },
    // ACC-REL-3: 앱 미등록(최초 출시)으로 수동 단계 대기 중인 릴리즈 티켓(G-APP·G-LISTING·G-FORMS)
    releaseManual: (b) => {
      const p = server.db.sqlite
        .prepare('SELECT id FROM projects WHERE slug = ?')
        .get(b.project) as { id: string } | undefined;
      if (!p) throw new Error(`프로젝트 없음: ${b.project}`);
      const t0 = createTicket(repo, {
        projectId: p.id,
        type: 'release',
        title: '릴리즈 1.2.0',
        description: '',
        priority: 'medium',
        origin: 'admin',
      });
      const config = {
        versionName: '1.2.0',
        versionCode: 12,
        track: 'internal',
        userFraction: null,
        releaseNotes: { 'ko-KR': '첫 출시' },
        deploy: {
          target: 'google_play',
          packageName: 'com.example.shop',
          buildCommand: 'make dist',
          artifactPath: 'app.aab',
          versionFile: 'app/build.gradle.kts',
          stackType: 'android',
        },
        testCommand: '',
        defaultBranch: 'main',
      };
      createRelease(repo, {
        ticketId: t0.id,
        projectId: p.id,
        configJson: JSON.stringify(config),
        deployTarget: 'google_play',
        track: 'internal',
        versionName: '1.2.0',
        versionCode: 12,
        tagName: 'v1.2.0',
        tagCommitSha: 'abcdef1234567890',
      });
      const guides: [string, string, string][] = [
        ['G-APP', 'Play Console에 앱 등록', '서버가 edits.insert 성공을 확인합니다.'],
        ['G-LISTING', '스토어 등록정보 입력', '서버가 확인할 수 없음'],
        ['G-FORMS', '정책 설문·등록정보 완료', '서버가 반영을 다시 시도합니다.'],
      ];
      for (const [id, title, hint] of guides) {
        createReleaseManualStep(repo, {
          ticketId: t0.id,
          guideId: id,
          instructions: `## [수동 단계 ${id}] ${title}\n\n### 왜 필요한가\nGoogle Play에 앱이 없습니다.\n### 할 일\n콘솔에서 진행합니다.`,
          verifyHint: hint,
        });
      }
      const t = updateTicket(repo, t0.id, {
        status: 'manual_step',
        waitingFor: 'action',
        holdReason: 'manual_step',
      });
      touch(t);
      return { key: t.key, id: t.id };
    },
    setStatus: (b) => {
      const cur = need(b.ticket);
      const t = updateTicket(repo, cur.id, {
        ...(b.status ? { status: b.status } : {}),
        ...(b.waitingFor ? { waitingFor: b.waitingFor } : {}),
        ...(b.status === 'done'
          ? { resolution: 'completed' as const, completedAt: clock.now() }
          : b.status === 'canceled'
            ? { resolution: 'canceled' as const, completedAt: clock.now() }
            : {}),
      });
      touch(t);
      return { ok: true };
    },
    comment: (b) => {
      const t = need(b.ticket);
      const c = comment(t.id, t.projectId, {
        ticketId: t.id,
        author: b.author ?? 'ai',
        kind: b.kind ?? 'note',
        body: masker.mask(String(b.body)),
        source: 'server',
        runId: b.runId ?? null,
      });
      return { id: c.id };
    },
    question: (b) => {
      const t = need(b.ticket);
      updateTicket(repo, t.id, { status: 'spec_writing', waitingFor: 'answer' });
      const q = comment(t.id, t.projectId, {
        ticketId: t.id,
        author: 'ai',
        kind: 'question',
        body: b.body ?? '무엇을 택할까요?',
        source: 'server',
      });
      createDecisionRequest(repo, {
        ticketId: t.id,
        questionCommentId: q.id,
        mode: 'ask',
        stage: b.stage ?? '요구사항 단계',
        summary: b.summary ?? '요구사항이 서로 충돌합니다.',
        options: b.options ?? [
          { no: 1, text: '오프라인 기능 제외', recommended: true },
          { no: 2, text: '기기에 저장' },
        ],
      });
      // 답변이 오면 작업이 다시 대기열에 들어가는지 볼 수 있게 대기 작업을 하나 둔다.
      server.db.sqlite
        .prepare(
          `INSERT INTO jobs(id,project_id,ticket_id,kind,resource,persona,state,wait_reason,queue_rank,queued_at,created_at)
           VALUES(?,?,?,'spec_plan','ai','spec_writer','waiting','answer',1,?,?)`,
        )
        .run(ids.next(), t.projectId, t.id, clock.now(), clock.now());
      touch(getTicket(repo, t.id)!);
      return { questionCommentId: q.id };
    },
    approval: (b) => {
      const t = need(b.ticket);
      updateTicket(repo, t.id, { status: 'spec_approval', waitingFor: 'approval' });
      const req = comment(t.id, t.projectId, {
        ticketId: t.id,
        author: 'system',
        kind: 'approval_request',
        body: '승인 요청',
        source: 'server',
      });
      const a = createApproval(repo, {
        ticketId: t.id,
        kind: 'spec',
        requestCommentId: req.id,
        commitSha: 'a1b2c3d4e5f6a7b8',
        documents: [{ path: 'spec/04.md', blobSha: 'b1' }],
      });
      touch(getTicket(repo, t.id)!);
      return { approvalId: a.id, commitSha: a.commitSha };
    },
    /** spec 문서가 있는 git 저장소를 프로젝트 폴더에 만든다(ACC-SPEC-1·2). */
    specRepo: (b) => {
      const dir = path.join(projectsDir, String(b.project));
      const git = (...a: string[]): string =>
        execFileSync(
          'git',
          ['-C', dir, '-c', 'user.name=e2e', '-c', 'user.email=e2e@example.invalid', ...a],
          {
            encoding: 'utf8',
          },
        );
      git('init', '-q', '-b', 'main');
      git('config', 'user.name', 'e2e');
      git('config', 'user.email', 'e2e@example.invalid');
      fs.mkdirSync(path.join(dir, 'spec'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'spec/README.md'), '# 색인\n\n- `spec/auth.md`\n');
      fs.writeFileSync(
        path.join(dir, 'spec/auth.md'),
        '# 인증\n\n로그인 5회 실패 시 잠금\n\n```mermaid\ngraph TD; A-->B;\n```\n',
      );
      git('add', '-A');
      git('commit', '-q', '-m', 'docs(spec): 초기 문서\n\nSpec-Action: write\n');
      return { head: git('rev-parse', 'HEAD').trim() };
    },
    /** 승인 대기 `new_dev` 티켓과 worktree·브랜치 변경·승인 요청을 만든다. */
    specTicket: async (b) => {
      const p = server.db.sqlite
        .prepare('SELECT id, folder_path AS dir FROM projects WHERE slug = ?')
        .get(b.project) as { id: string; dir: string } | undefined;
      if (!p) throw new Error(`프로젝트 없음: ${b.project}`);
      let t = createTicket(repo, {
        projectId: p.id,
        type: 'new_dev',
        title: b.title ?? '새 기능',
        origin: 'admin',
      });
      t = updateTicket(repo, t.id, { status: 'spec_approval', waitingFor: 'approval' });
      const wt = path.join(root, 'worktrees', `${b.project}-${t.key}`);
      const g = (cwd: string, ...a: string[]): string =>
        execFileSync(
          'git',
          ['-C', cwd, '-c', 'user.name=e2e', '-c', 'user.email=e2e@example.invalid', ...a],
          {
            encoding: 'utf8',
          },
        );
      g(p.dir, 'worktree', 'add', '-q', '-b', `ticket/${t.key}`, wt, 'main');
      const base = g(wt, 'rev-parse', 'HEAD').trim();
      fs.writeFileSync(
        path.join(wt, 'spec/auth.md'),
        '# 인증\n\n로그인 3회 실패 시 잠금\n\n```mermaid\ngraph TD; A-->B;\n```\n',
      );
      g(wt, 'add', '-A');
      g(
        wt,
        'commit',
        '-q',
        '-m',
        `docs(spec): 잠금 횟수 변경 [${t.key}]\n\nTicket: ${t.key}\nSpec-Action: write\n`,
      );
      const head = g(wt, 'rev-parse', 'HEAD').trim();
      upsertTicketBranch(repo, {
        ticketId: t.id,
        branchName: `ticket/${t.key}`,
        worktreePath: wt,
        baseCommit: base,
        headCommit: head,
        state: 'active',
      });
      const tg = await collectSpecTargets(new SystemGitCli(), wt, 'main');
      const ap = createSpecApprovalRequest(repo, t, {
        commitSha: tg.commitSha,
        targets: tg.targets,
      });
      touch(getTicket(repo, t.id)!);
      return { key: t.key, id: t.id, approvalId: ap.id, commitSha: tg.commitSha };
    },
    /** 티켓의 수정을 기본 브랜치에 반영한 것처럼 commit한다(ACC-SPEC-2). */
    specMerge: (b) => {
      const t = need(b.ticket);
      const p = server.db.sqlite
        .prepare('SELECT folder_path AS dir FROM projects WHERE id = ?')
        .get(t.projectId) as {
        dir: string;
      };
      fs.writeFileSync(path.join(p.dir, String(b.path)), String(b.content));
      const g = (...a: string[]): string =>
        execFileSync(
          'git',
          ['-C', p.dir, '-c', 'user.name=e2e', '-c', 'user.email=e2e@example.invalid', ...a],
          {
            encoding: 'utf8',
          },
        );
      g('add', '-A');
      g(
        'commit',
        '-q',
        '-m',
        `docs(spec): ${b.summary} [${t.key}]\n\nTicket: ${t.key}\nSpec-Action: write\n`,
      );
      const sha = g('rev-parse', 'HEAD').trim();
      recordCommit(repo, {
        projectId: t.projectId,
        sha,
        ticketId: t.id,
        runId: null,
        linkSource: 'server',
        origin: 'server',
        isMerge: 0,
        onDefaultBranch: 1,
        subject: `docs(spec): ${b.summary} [${t.key}]`,
        committedAt: clock.now(),
      });
      return { sha };
    },
    /** 끝난 run 1건과 원본 로그 파일을 만든다(ACC-LOG-1·2, ACC-TKT-2). */
    run: (b) => {
      const t = need(b.ticket);
      const job = enqueueJob(repo, {
        projectId: t.projectId,
        ticketId: t.id,
        kind: b.kind ?? 'implement',
        resource: 'ai',
        persona: 'impl_backend',
      });
      const sessionId = ids.next();
      createAiSession(repo, {
        id: sessionId,
        projectId: t.projectId,
        ticketId: t.id,
        cwd: root,
        persona: 'impl_backend',
      });
      const dir = path.join(env.DATA_ROOT, 'logs', 'runs', ids.next());
      fs.mkdirSync(dir, { recursive: true });
      const run = startRun(repo, {
        jobId: job.id,
        projectId: t.projectId,
        ticketId: t.id,
        sessionId,
        persona: 'impl_backend',
        config: { model: 'fake' },
        input: {},
        logDir: dir,
        model: 'fake',
      });
      const at = (text: string): string => (b.raw ? text : masker.mask(text));
      fs.writeFileSync(path.join(dir, 'prompt.md'), at(String(b.prompt ?? '프롬프트 본문')));
      fs.writeFileSync(path.join(dir, 'args.json'), JSON.stringify({ args: ['-p'] }));
      fs.writeFileSync(
        path.join(dir, 'stream.jsonl'),
        at(String(b.stream ?? '{"type":"result"}\n')),
      );
      fs.writeFileSync(path.join(dir, 'stderr.log'), at(String(b.stderr ?? '')));
      const failed = b.status === 'failed';
      finishRun(repo, run.id, {
        status: failed ? 'failed' : 'succeeded',
        exitCode: failed ? 1 : 0,
        ...(failed ? { verifyExitCode: 2, failureSummary: '검증 명령이 실패했습니다.' } : {}),
        turns: 3,
        costUsd: 0.12,
        headAfter: 'abc1234',
      });
      server.db.sqlite
        .prepare(`UPDATE jobs SET state = ?, finished_at = ? WHERE id = ?`)
        .run(failed ? 'failed' : 'succeeded', clock.now(), job.id);
      comment(t.id, t.projectId, {
        ticketId: t.id,
        author: 'ai',
        kind: 'progress',
        body: 'run 시작',
        source: 'server',
        runId: run.id,
      });
      comment(t.id, t.projectId, {
        ticketId: t.id,
        author: 'ai',
        kind: 'progress',
        body: failed ? 'run 실패' : 'run 완료',
        source: 'server',
        runId: run.id,
      });
      return { runId: run.id, logDir: dir };
    },
    /** 서버 시계를 앞으로 돌린다(재시도 대기 등을 실제로 기다리지 않는다). */
    skew: (b) => {
      clock.skew(Number(b.ms ?? 0));
      return { now: clock.now() };
    },
    /** 정리 후보 1건: 100일 지난 5GB 파일(허용 목록 밖). 여유 공간은 1GB로 둔다. */
    cleanupSeed: () => {
      const big = path.join(home, 'Videos', `movie-${ids.next()}.bin`);
      fs.mkdirSync(path.dirname(big), { recursive: true });
      fs.writeFileSync(big, '');
      fs.truncateSync(big, 5 * GB);
      const old = new Date(clock.now() - 120 * MS_DAY);
      fs.utimesSync(big, old, old);
      disk.setDefault(1 * GB);
      return { path: big };
    },
    exists: (b) => ({ exists: fs.existsSync(String(b.path)) }),
    slack: () => ({ calls: slack.calls, forbidden: slack.forbidden }),
    slackFail: (b) => {
      slack.failStatus = Number(b.status ?? 0);
      return { ok: true };
    },
    /** 데이터 루트 전체에서 문자열을 찾는다(ACC-LOG-2). */
    grep: (b) => {
      const hits: string[] = [];
      const walk = (d: string): void => {
        for (const e of fs.readdirSync(d, { withFileTypes: true })) {
          const p = path.join(d, e.name);
          if ((b.exclude as string[] | undefined)?.some((x) => p.includes(x))) continue;
          if (e.isDirectory()) walk(p);
          else if (e.isFile() && fs.readFileSync(p).includes(String(b.needle))) hits.push(p);
        }
      };
      walk(env.DATA_ROOT);
      return { hits };
    },
  };

  const ctl = http.createServer((req, res) => {
    void (async () => {
      const name = (req.url ?? '').replace(/^\/ctl\//, '').split('?')[0] ?? '';
      const fn = actions[name];
      if (!fn) {
        res.writeHead(404).end('{"error":"unknown action"}');
        return;
      }
      try {
        const out = await fn(await readBody(req));
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(out ?? {}));
      } catch (e) {
        res
          .writeHead(500, { 'content-type': 'application/json' })
          .end(JSON.stringify({ error: (e as Error).message }));
      }
    })();
  });
  await new Promise<void>((r) => ctl.listen(CTL_PORT, '127.0.0.1', r));
  process.stdout.write(`e2e-server ready ${origin} ctl=${CTL_PORT} root=${root}\n`);

  const stop = (): void => {
    void (async () => {
      ctl.close();
      await slack.stop();
      await server.stop('e2e');
      if (!process.env.E2E_ROOT) fs.rmSync(root, { recursive: true, force: true });
      process.exit(0);
    })();
  };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
}

async function enrollTotp(
  app: Awaited<ReturnType<typeof startServer>>['app'],
  origin: string,
  clock: SkewClock,
): Promise<string> {
  const host = new URL(origin).host;
  const headers = { host, origin, 'x-forwarded-for': '10.0.0.1', 'user-agent': 'e2e-enroll' };
  const post = async (url: string, payload: unknown) => {
    const r = await app.inject({
      method: 'POST',
      url: `/api/v1${url}`,
      headers,
      payload: payload as object,
    });
    if (r.statusCode >= 300) throw new Error(`${url} ${r.statusCode} ${r.body}`);
    return r.json<Record<string, any>>();
  };
  const l = await post('/auth/login', { username: ADMIN_USER, password: ADMIN_PASSWORD });
  const en = await post('/auth/totp/enroll', { challengeToken: l.challengeToken });
  await post('/auth/totp/verify', {
    challengeToken: l.challengeToken,
    code: totpCode(en.secret, clock.now()),
  });
  return en.secret as string;
}

main().catch((e: unknown) => {
  process.stderr.write(`e2e-server 실패: ${(e as Error).stack ?? String(e)}\n`);
  process.exit(1);
});
