import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ClaudeCliAdapter } from '../../src/adapters/ai/index.js';
import { FakeClock, SystemClock } from '../../src/adapters/host/clock.js';
import { SequentialIdGen } from '../../src/adapters/host/id-gen.js';
import { FakeNotifier } from '../../src/adapters/host/sd-notify.js';
import { SystemProcessTable } from '../../src/adapters/host/process-table.js';
import { SystemSpawner } from '../../src/adapters/process/spawn.js';
import type { ServerEnv } from '../../src/config/index.js';
import {
  createProject,
  createTicket,
  getTicket,
  getTicketBranch,
  listComments,
  listJobsByTicket,
  listPlansWithItems,
  listRunsByTicket,
  listSubtasks,
  setSetting,
  type RepoDeps,
  type TicketRow,
} from '../../src/db/repos/index.js';
import { startServer, type RunningServer } from '../../src/main.js';
import { Outbox, TicketCore } from '../../src/workflows/ticket-core.js';
import { cloneOrigin, createBareOrigin, git } from '../harness/bare-repo.js';
import { getTestRoot } from '../harness/test-root.js';

// Step 31: 이슈 처리 흐름(05 5절, ACC-WF-2·ACC-TKT-4 백엔드 부분) — 가짜 claude·bare 저장소로 `done`까지.

const ORIGIN = 'https://dev.example.test';
let n = 0;

/** 가짜 claude가 내보내는 stream-json: 마지막 결과에 ```json 블록을 담는다. */
function stream(file: string, payload: unknown): string {
  const text = `완료했습니다.\n\`\`\`json\n${JSON.stringify(payload)}\n\`\`\``;
  const lines = [
    { type: 'system', subtype: 'init', session_id: '00000000-0000-4000-8000-000000000001' },
    {
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: text,
      session_id: '00000000-0000-4000-8000-000000000001',
      num_turns: 1,
      total_cost_usd: 0.01,
    },
  ];
  fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  return file;
}

interface Env {
  s: RunningServer;
  clock: FakeClock;
  repo: RepoDeps;
  core: TicketCore;
  projectId: string;
  dir: string;
  bare: string;
  root: string;
  /** 시나리오 항목을 정한다. `result`는 이 시험이 만든 stream 파일 */
  scenario(calls: unknown[]): void;
  callKinds(): string[];
  /** 조건이 참이 될 때까지 시계를 앞으로 돌리며 기다린다 */
  until(cond: () => boolean, what: string): Promise<void>;
  mkTicket(over?: Partial<Parameters<typeof createTicket>[1]>): TicketRow;
  out(name: string, payload: unknown): string;
}

async function withEnv(fn: (e: Env) => Promise<void>): Promise<void> {
  const root = path.join(getTestRoot().root, `issue-flow-${++n}`);
  fs.mkdirSync(root, { recursive: true });
  const env: ServerEnv = {
    PORT: 8720,
    DATA_ROOT: path.join(root, 'data'),
    PUBLIC_ORIGIN: ORIGIN,
    CLIENT_IP_HEADER: 'x-forwarded-for',
    LOG_LEVEL: 'info',
    SESSION_SECRET: Buffer.alloc(32, 7).toString('base64'),
    VAPID_PUBLIC_KEY: 'pub',
    VAPID_PRIVATE_KEY: 'priv',
    VAPID_SUBJECT: 'mailto:a@b.test',
    SYSTEM_REPO_PATH: path.join(root, 'sys'),
  };
  const gitHome = path.join(root, 'githome');
  fs.mkdirSync(gitHome, { recursive: true });
  fs.writeFileSync(
    path.join(gitHome, '.gitconfig'),
    '[user]\n\tname = t\n\temail = t@example.invalid\n[init]\n\tdefaultBranch = main\n',
  );
  process.env.HOME = gitHome;

  const bare = createBareOrigin();
  const dir = cloneOrigin(bare, path.join(root, 'proj'));
  git(dir, 'config', 'user.name', 't');
  git(dir, 'config', 'user.email', 't@example.invalid');

  const scenarioFile = path.join(root, 'scenario.json');
  const callsFile = path.join(root, 'calls.jsonl');
  fs.writeFileSync(scenarioFile, JSON.stringify({ calls: [] }));
  const ai = new ClaudeCliAdapter({
    spawner: new SystemSpawner(new SystemProcessTable()),
    clock: new SystemClock(),
    baseEnv: {
      PATH: process.env.PATH ?? '',
      HOME: gitHome,
      CLAUDE_FAKE_SCENARIO: scenarioFile,
      CLAUDE_FAKE_LOG: callsFile,
    },
    isRoot: false,
  });
  const clock = new FakeClock();
  const ids = new SequentialIdGen();
  const s = await startServer({
    env,
    port: 0,
    clock,
    ids,
    notifier: new FakeNotifier(),
    dbFile: ':memory:',
    watchdogMs: null,
    masterKey: Buffer.alloc(32, 9),
    milestone: 'M4',
    ai,
    resourceProbe: {
      read: async () => ({
        memoryGiB: 16,
        load: 0.1,
        loadAvg1: 0.1,
        cpuCount: 4,
        diskFreeGb: 100,
        failed: [],
      }),
    },
    homeDir: path.join(root, 'home'),
    releaseDir: path.join(root, 'home', 'apps', 'devserver'),
  });
  const repo: RepoDeps = { db: s.db.db, clock, ids };
  const core = new TicketCore({ repo, bus: s.bus, dataRoot: env.DATA_ROOT, milestone: 'M4' });
  const project = createProject(repo, {
    slug: 'shop',
    ticketPrefix: 'SHOP',
    name: 'Shop',
    stack: 'node',
    folderPath: dir,
    status: 'active',
    createdVia: 'onboarding',
  });
  setSetting(
    repo,
    { scope: 'project', projectId: project.id },
    'verifyCommand',
    'test -f src/a.txt',
  );
  const envRef: { current?: Env } = {};
  const e: Env = {
    s,
    clock,
    repo,
    core,
    projectId: project.id,
    dir,
    bare,
    root,
    scenario: (calls) => {
      fs.writeFileSync(scenarioFile, JSON.stringify({ calls }));
      fs.rmSync(callsFile, { force: true });
    },
    callKinds: () =>
      fs.existsSync(callsFile)
        ? fs
            .readFileSync(callsFile, 'utf8')
            .split('\n')
            .filter(Boolean)
            .map((l) => JSON.parse(l) as { jobKind: string | null; callIndex: number | null })
            .filter((l) => l.callIndex !== null)
            .map((l) => String(l.jobKind))
        : [],
    until: async (cond, what) => {
      const e = envRef.current as Env;
      for (let i = 0; i < 600; i++) {
        if (cond()) return;
        clock.advance(6_000);
        await new Promise((r) => setTimeout(r, 25));
      }
      const dump = e.s.db.sqlite
        .prepare(
          `SELECT t.key, t.status, t.waiting_for AS w, t.hold_reason AS h, (SELECT group_concat(j.kind || ':' || j.state || ':' || COALESCE(j.wait_reason,'') , ',') FROM jobs j WHERE j.ticket_id = t.id) AS jobs FROM tickets t`,
        )
        .all();
      const errs = [
        ...e.s.db.sqlite.prepare(`SELECT body FROM comments WHERE kind = 'error'`).all(),
        ...e.s.db.sqlite.prepare(`SELECT * FROM jobs WHERE kind = 'merge'`).all(),
      ];
      throw new Error(`시간 안에 끝나지 않음: ${what} ${JSON.stringify({ dump, errs })}`);
    },
    mkTicket: (over = {}) => {
      const t = core.tx((r) => {
        const row = createTicket(r, {
          projectId: project.id,
          type: 'issue',
          title: '로그인 오류',
          description: '잘못된 비밀번호에 500이 난다.',
          origin: 'admin',
          ...over,
        });
        core.registerJob(r, row);
        return row;
      });
      const outbox = new Outbox();
      outbox.push({ type: 'ticket.created', projectId: project.id, ticketId: t.id, data: {} });
      core.flush(outbox);
      return t;
    },
    out: (name, payload) => stream(path.join(root, `${name}.jsonl`), payload),
  };
  envRef.current = e;
  try {
    await fn(e);
  } finally {
    await s.stop();
  }
}

const analysis = (verdict: string) => ({
  outcome: 'completed',
  summary: '분석했습니다.',
  data: {
    causeSummary: '비밀번호 검증 예외 처리 누락',
    impactScope: 'src/auth',
    specVerdict: verdict,
    verdictReason: '코드 결함이며 spec 서술은 그대로다.',
  },
});

const plan = {
  outcome: 'completed',
  summary: '두 항목으로 나눴습니다.',
  data: {
    items: [
      {
        seq: 1,
        title: '예외 처리 추가',
        detail: 'src/a.txt를 만든다.',
        dependsOn: [],
        role: 'impl_backend',
        changeFiles: ['src/a.txt'],
      },
      {
        seq: 2,
        title: '시험 추가',
        detail: 'src/b.txt를 만든다.',
        dependsOn: [1],
        role: 'reviewer_tester',
        changeFiles: ['src/b.txt'],
      },
    ],
  },
};

const impl = { outcome: 'completed', summary: '구현했습니다.', data: {} };

describe('이슈 처리 흐름(05 5절) [FR-WF-1·2·7·10~14]', { timeout: 60_000 }, () => {
  // 하위 순차 Step 4: 새 하위 티켓은 메인 브랜치에 commit만 하고 완료 처리(Step 5)가 아직 `merge_sub`를 등록한다.
  // 완료 경로가 바뀌는 Step 5에서 다시 켠다.
  it('분석(no_change) → 계획 → 하위 티켓 구현 → 머지 → 브랜치 삭제 → done (ACC-WF-2)', async () => {
    await withEnv(async (e) => {
      e.scenario([
        { match: { jobKind: 'analyze' }, result: e.out('analyze', analysis('no_change')) },
        { match: { jobKind: 'impl_plan' }, result: e.out('plan', plan) },
        {
          match: { jobKind: 'implement' },
          writeFiles: { 'src/a.txt': 'a\n' },
          result: e.out('impl1', impl),
        },
        {
          match: { jobKind: 'implement' },
          writeFiles: { 'src/b.txt': 'b\n' },
          result: e.out('impl2', impl),
        },
      ]);
      const t = e.mkTicket();
      await e.until(() => getTicket(e.repo, t.id)?.status === 'done', '티켓 done');

      const done = getTicket(e.repo, t.id) as TicketRow;
      expect(done.resolution).toBe('completed');
      expect(e.callKinds()).toEqual(['analyze', 'impl_plan', 'implement', 'implement']);

      // 분석 결과 코멘트(ai)와 구현 계획 이력
      const comments = listComments(e.repo, t.id);
      expect(comments.some((c) => c.author === 'ai' && c.body.includes('spec 판정'))).toBe(true);
      const plans = listPlansWithItems(e.repo, t.id, 'impl');
      expect(plans).toHaveLength(1);
      expect(plans[0]?.items.map((i) => i.state)).toEqual(['done', 'done']);

      // 하위 티켓 2개, 모두 done, 의존 순서대로 구현
      const subs = listSubtasks(e.repo, t.id);
      expect(subs.map((s) => s.status)).toEqual(['done', 'done']);
      expect(subs.map((s) => s.persona)).toEqual(['impl_backend', 'reviewer_tester']);

      // 기본 브랜치: `--no-ff` 머지 commit(부모 2개), 두 파일 모두 포함, origin에도 반영
      const head = git(e.dir, 'rev-parse', 'main').trim();
      expect(git(e.dir, 'rev-list', '--parents', '-n', '1', head).trim().split(' ')).toHaveLength(
        3,
      );
      expect(git(e.dir, 'show', 'main:src/a.txt')).toBe('a\n');
      expect(git(e.dir, 'show', 'main:src/b.txt')).toBe('b\n');
      expect(git(e.bare, 'rev-parse', 'main').trim()).toBe(head);
      expect(git(e.dir, 'log', '-1', '--format=%s', 'main')).toContain(`[${t.key}]`);

      // 티켓·하위 브랜치와 worktree 삭제
      // 삭제는 `done` 전이 뒤에 이어서 하므로 끝날 때까지 기다린다.
      const branchList = (): string => git(e.dir, 'branch', '--format=%(refname:short)');
      await e.until(
        () =>
          getTicketBranch(e.repo, t.id)?.state === 'deleted' && !branchList().includes('ticket/'),
        '브랜치 삭제',
      );
      expect(branchList().trim()).toBe('main');
      expect(getTicketBranch(e.repo, t.id)?.state).toBe('deleted');
      expect(fs.existsSync(path.join(e.root, 'data', 'worktrees', 'shop', t.key))).toBe(false);

      // 작업 이력: 모든 작업이 끝났고 run이 남아 있다
      expect(listJobsByTicket(e.repo, t.id).every((j) => j.state === 'succeeded')).toBe(true);
      // 상위 티켓의 run은 분석·계획 2건, 각 하위 티켓에 구현 run 1건씩
      expect(listRunsByTicket(e.repo, t.id).map((r) => r.status)).toEqual([
        'succeeded',
        'succeeded',
      ]);
      for (const sub of subs) {
        expect(listRunsByTicket(e.repo, sub.id).map((r) => r.status)).toEqual(['succeeded']);
      }
    });
  });

  it('하위 티켓 구현 run은 메인 worktree에서 돌고 commit이 메인 브랜치에 쌓인다(하위 브랜치 없음)', async () => {
    await withEnv(async (e) => {
      e.scenario([
        { match: { jobKind: 'analyze' }, result: e.out('analyze', analysis('no_change')) },
        { match: { jobKind: 'impl_plan' }, result: e.out('plan', plan) },
        {
          match: { jobKind: 'implement' },
          writeFiles: { 'src/a.txt': 'a\n' },
          result: e.out('impl1', impl),
        },
      ]);
      const t = e.mkTicket();
      await e.until(
        () =>
          listSubtasks(e.repo, t.id).some((s) =>
            listJobsByTicket(e.repo, s.id).some(
              (j) => j.kind === 'implement' && j.state === 'succeeded',
            ),
          ),
        '첫 하위 티켓 구현 run',
      );
      const sub = listSubtasks(e.repo, t.id)[0] as TicketRow;

      // 하위 티켓 자신의 브랜치 기록·ref가 없다
      expect(getTicketBranch(e.repo, sub.id)).toBeUndefined();
      expect(git(e.dir, 'branch', '--format=%(refname:short)')).not.toContain(`ticket/${sub.key}`);

      // commit은 메인 브랜치에 쌓이고 trailer·연결은 하위 티켓, head_commit은 메인 행
      const mainBranch = getTicketBranch(e.repo, t.id);
      expect(mainBranch?.branchName).toBe(`ticket/${t.key}`);
      const head = git(e.dir, 'rev-parse', `ticket/${t.key}`).trim();
      expect(mainBranch?.headCommit).toBe(head);
      expect(git(e.dir, 'log', '-1', '--format=%B', head)).toContain(`Ticket: ${sub.key}`);
      expect(git(e.dir, 'show', `ticket/${t.key}:src/a.txt`)).toBe('a\n');
      const linked = e.s.db.sqlite
        .prepare('SELECT ticket_id AS id FROM git_commits WHERE sha = ?')
        .get(head) as { id: string } | undefined;
      expect(linked?.id).toBe(sub.id);
      // run은 메인 worktree에서 돌았다(하위 worktree 폴더 없음)
      expect(fs.existsSync(path.join(e.root, 'data', 'worktrees', 'shop', sub.key))).toBe(false);
    });
  });

  it('분석 결과 no_action이면 사람이 "변경 없이 완료"를 누를 때까지 멈춘다(T-ISS-04)', async () => {
    await withEnv(async (e) => {
      e.scenario([
        { match: { jobKind: 'analyze' }, result: e.out('analyze', analysis('no_action')) },
      ]);
      const t = e.mkTicket();
      await e.until(
        () => getTicket(e.repo, t.id)?.holdReason === 'no_change_needed',
        'no_change_needed 대기',
      );
      const waiting = getTicket(e.repo, t.id) as TicketRow;
      expect(waiting.status).toBe('analyzing');
      expect(waiting.waitingFor).toBe('action');
      // 다음 작업(계획)을 등록하지 않는다
      expect(listJobsByTicket(e.repo, t.id).filter((j) => j.state === 'queued')).toHaveLength(0);
      expect(e.callKinds()).toEqual(['analyze']);

      const outbox = new Outbox();
      e.core.tx((r) =>
        e.core.applyTransition(
          r,
          getTicket(r, t.id) as TicketRow,
          { type: 'confirm_no_change' },
          e.core.buildContext(r, getTicket(r, t.id) as TicketRow),
          { userId: null, outbox },
        ),
      );
      const closed = getTicket(e.repo, t.id) as TicketRow;
      expect(closed.status).toBe('done');
      expect(closed.resolution).toBe('no_change');
      // 브랜치·worktree를 만들지 않았다
      expect(git(e.dir, 'branch', '--format=%(refname:short)').trim()).toBe('main');
    });
  });

  it('검증 명령이 계속 실패하면 하위 티켓이 action/failed로 멈추고 머지하지 않는다', async () => {
    await withEnv(async (e) => {
      setSetting(e.repo, { scope: 'project', projectId: e.projectId }, 'maxRetries', 0);
      e.scenario([
        { match: { jobKind: 'analyze' }, result: e.out('analyze', analysis('no_change')) },
        { match: { jobKind: 'impl_plan' }, result: e.out('plan', plan) },
        // src/a.txt를 만들지 않아 `test -f src/a.txt`가 실패한다
        {
          match: { jobKind: 'implement' },
          writeFiles: { 'src/other.txt': 'x\n' },
          result: e.out('impl1', impl),
        },
      ]);
      const t = e.mkTicket();
      await e.until(
        () => listSubtasks(e.repo, t.id).some((s) => s.waitingFor === 'action'),
        '하위 티켓 실패 대기',
      );
      const sub = listSubtasks(e.repo, t.id)[0] as TicketRow;
      expect(sub.holdReason).toBe('failed');
      expect(getTicket(e.repo, t.id)?.status).toBe('implementing');
      expect(git(e.dir, 'show', 'main:README.md')).toContain('seed');
      expect(() => git(e.dir, 'show', 'main:src/other.txt')).toThrow();
      expect(
        listComments(e.repo, sub.id).some(
          (c) => c.kind === 'error' && c.body.includes('검증 명령'),
        ),
      ).toBe(true);
    });
  });

  it('새 worktree를 만들면 setupCommand를 한 번 실행한 뒤 검증한다(09 4.1절 6번)', async () => {
    await withEnv(async (e) => {
      const setupLog = path.join(e.root, 'setup.log');
      const marker = path.join(e.root, 'deps-ready');
      const project = { scope: 'project' as const, projectId: e.projectId };
      setSetting(e.repo, project, 'setupCommand', `pwd >> '${setupLog}' && touch '${marker}'`);
      setSetting(e.repo, project, 'verifyCommand', `test -f src/a.txt && test -f '${marker}'`);
      e.scenario([
        { match: { jobKind: 'analyze' }, result: e.out('analyze', analysis('no_change')) },
        { match: { jobKind: 'impl_plan' }, result: e.out('plan', plan) },
        {
          match: { jobKind: 'implement' },
          writeFiles: { 'src/a.txt': 'a\n' },
          result: e.out('impl1', impl),
        },
      ]);
      const t = e.mkTicket();
      await e.until(
        () =>
          listSubtasks(e.repo, t.id).some((s) =>
            listJobsByTicket(e.repo, s.id).some(
              (j) => j.kind === 'implement' && j.state === 'succeeded',
            ),
          ),
        '첫 하위 티켓 구현 run',
      );
      const wt = getTicketBranch(e.repo, t.id)?.worktreePath as string;
      expect(fs.readFileSync(setupLog, 'utf8').trim().split('\n')).toEqual([fs.realpathSync(wt)]);
    });
  });

  it('setupCommand가 실패하면 만든 worktree를 되돌리고 구현을 실패로 판정한다', async () => {
    await withEnv(async (e) => {
      const project = { scope: 'project' as const, projectId: e.projectId };
      setSetting(e.repo, project, 'maxRetries', 0);
      setSetting(e.repo, project, 'setupCommand', 'echo 의존성 설치 실패 >&2; exit 3');
      e.scenario([
        { match: { jobKind: 'analyze' }, result: e.out('analyze', analysis('no_change')) },
        { match: { jobKind: 'impl_plan' }, result: e.out('plan', plan) },
      ]);
      const t = e.mkTicket();
      await e.until(
        () =>
          listSubtasks(e.repo, t.id).some((s) =>
            listJobsByTicket(e.repo, s.id).some(
              (j) => j.kind === 'implement' && j.state === 'failed',
            ),
          ),
        '하위 티켓 구현 실패',
      );
      expect(e.callKinds()).not.toContain('implement');
      expect(getTicketBranch(e.repo, t.id)).toBeUndefined();
      expect(fs.existsSync(path.join(e.root, 'data', 'worktrees', 'shop', t.key))).toBe(false);
      expect(git(e.dir, 'branch', '--format=%(refname:short)')).not.toContain(`ticket/${t.key}`);
    });
  });
});

// Step 45: 하위 티켓 병렬·`merge_sub`(TS-PAR, ERR-PAR-1, ACC-AGT-1).
describe(
  '하위 티켓 병렬 실행과 merge_sub 충돌 해결 (19 4절, 09 5.3절)',
  { timeout: 60_000 },
  () => {
    const parallelPlan = {
      outcome: 'completed',
      summary: '독립된 두 항목입니다.',
      data: {
        items: [
          {
            seq: 1,
            title: '로그인 예외 처리',
            detail: 'src/a.txt를 만든다.',
            dependsOn: [],
            role: 'impl_backend',
            changeFiles: ['src/login.txt'],
          },
          {
            seq: 2,
            title: '화면 문구',
            detail: 'src/a.txt를 만든다.',
            dependsOn: [],
            role: 'impl_frontend',
            changeFiles: ['src/ui.txt'],
          },
        ],
      },
    };

    // 하위 티켓이 순차 실행되면(19 3.2절) 두 번째 하위 브랜치는 첫 머지 뒤 상위 HEAD에서 분기해 충돌이 나지 않는다.
    // 전환 전 하위 티켓의 충돌 경로는 Step 5·9에서 직접 만든 상태로 다시 시험한다.
    it.skip('같은 파일을 고친 하위 티켓은 두 번째 머지가 충돌 → 같은 하위 티켓의 해결 run → 재검증 → 머지 (ERR-PAR-1)', async () => {
      await withEnv(async (e) => {
        e.scenario([
          { match: { jobKind: 'analyze' }, result: e.out('analyze', analysis('no_change')) },
          { match: { jobKind: 'impl_plan' }, result: e.out('plan', parallelPlan) },
          {
            match: { jobKind: 'implement' },
            writeFiles: { 'src/a.txt': 'one\n' },
            delayMs: 400,
            result: e.out('impl1', impl),
          },
          {
            match: { jobKind: 'implement' },
            writeFiles: { 'src/a.txt': 'two\n' },
            delayMs: 400,
            result: e.out('impl2', impl),
          },
          {
            // 세 번째 호출 = 충돌을 낸 하위 티켓의 해결 run
            match: { jobKind: 'implement' },
            writeFiles: { 'src/a.txt': 'one\ntwo\n' },
            result: e.out('impl3', impl),
          },
        ]);
        const t = e.mkTicket();
        await e.until(() => getTicket(e.repo, t.id)?.status === 'done', '티켓 done');
        expect(e.callKinds()).toEqual([
          'analyze',
          'impl_plan',
          'implement',
          'implement',
          'implement',
        ]);

        const subs = listSubtasks(e.repo, t.id);
        expect(subs.map((s) => s.status)).toEqual(['done', 'done']);
        // 충돌을 낸 쪽: error 코멘트(파일·먼저 머지한 티켓), 해결 후 횟수 초기화, changeFiles에 실제 변경 파일 추가
        const conflicted = subs.find((s) =>
          listComments(e.repo, s.id).some(
            (c) => c.kind === 'error' && c.body.includes('src/a.txt'),
          ),
        );
        expect(conflicted).toBeDefined();
        const errBody = listComments(e.repo, (conflicted as TicketRow).id).find(
          (c) => c.kind === 'error',
        )?.body;
        const other = subs.find((s) => s.id !== (conflicted as TicketRow).id) as TicketRow;
        expect(errBody).toContain(other.key);
        const fresh = getTicket(e.repo, (conflicted as TicketRow).id) as TicketRow;
        expect(JSON.parse(fresh.changeFilesJson ?? '[]')).toContain('src/a.txt');
        // 같은 하위 티켓에서 implement run이 2번(구현 + 해결), 역할은 유지
        const runs = listRunsByTicket(e.repo, fresh.id);
        expect(runs).toHaveLength(2);
        expect(runs.every((r) => r.persona === fresh.persona)).toBe(true);
        // 모든 run의 persona는 비어 있지 않다(ACC-AGT-1)
        for (const s of subs) {
          for (const r of listRunsByTicket(e.repo, s.id)) expect(r.persona).toBeTruthy();
        }
        // 기본 브랜치에는 해결된 내용만 반영되고 충돌 표시가 없다
        expect(git(e.dir, 'show', 'main:src/a.txt')).toBe('one\ntwo\n');
        // 하위 머지 commit 2건(Ticket trailer)이 상위 브랜치 이력에 남았다가 기본 브랜치로 들어갔다
        const log = git(e.dir, 'log', '--format=%B', 'main');
        expect(log).toContain(`Ticket: ${other.key}`);
        expect(log).toContain(`Ticket: ${(conflicted as TicketRow).key}`);
      });
    });
  },
);
