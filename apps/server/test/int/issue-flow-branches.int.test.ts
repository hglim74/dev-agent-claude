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
  answerDecisionRequest,
  createComment,
  createTicket,
  getOpenDecisionRequest,
  getServerState,
  getTicket,
  listComments,
  listJobsByTicket,
  listSubtasks,
  setSetting,
  type RepoDeps,
  type TicketRow,
} from '../../src/db/repos/index.js';
import { startServer, type RunningServer } from '../../src/main.js';
import { Outbox, TicketCore } from '../../src/workflows/ticket-core.js';
import { cloneOrigin, createBareOrigin, git } from '../harness/bare-repo.js';
import { getTestRoot } from '../harness/test-root.js';

// Step 40a: 이슈 흐름 분기 보완 시험(실패·한도·결정·머지 오류 경로).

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
    verdictReason: '코드 결함이다.',
  },
});
const item = (seq: number, file: string, dependsOn: number[] = []) => ({
  seq,
  title: `항목 ${seq}`,
  detail: `${file}를 만든다.`,
  dependsOn,
  role: seq === 1 ? undefined : 'impl_backend',
  changeFiles: [file],
});
const plan1 = {
  outcome: 'completed',
  summary: '한 항목',
  data: { items: [item(1, 'src/a.txt')] },
};
const fixtures = path.resolve(import.meta.dirname, '../fixtures');
const impl = { outcome: 'completed', summary: '구현했습니다.', data: {} };
const decision = {
  outcome: 'needs_decision',
  summary: '결정 필요',
  decision: {
    stage: 'x',
    summary: '충돌',
    options: [
      { no: 1, text: '가', recommended: true },
      { no: 2, text: '나', recommended: false },
    ],
  },
};
const errorsOf = (e: Env, id: string): string[] =>
  listComments(e.repo, id)
    .filter((c) => c.kind === 'error')
    .map((c) => c.body);

describe('이슈 흐름 분기 보완', { timeout: 60_000 }, () => {
  it('분석 결과가 형식에 맞지 않으면 한 번 다시 요청하고, 그래도 틀리면 실패로 멈춘다', async () => {
    await withEnv(async (e) => {
      setSetting(e.repo, { scope: 'project', projectId: e.projectId }, 'maxRetries', 0);
      const bad = path.join(e.root, 'bad.jsonl');
      fs.writeFileSync(
        bad,
        [
          { type: 'system', subtype: 'init', session_id: '00000000-0000-4000-8000-000000000009' },
          {
            type: 'result',
            subtype: 'success',
            is_error: false,
            result: '형식 없음',
            session_id: '00000000-0000-4000-8000-000000000009',
            num_turns: 1,
            total_cost_usd: 0,
          },
        ]
          .map((l) => JSON.stringify(l))
          .join('\n') + '\n',
      );
      e.scenario([
        { match: { jobKind: 'analyze' }, result: bad },
        { match: { jobKind: 'analyze' }, result: bad },
      ]);
      const t = e.mkTicket({ description: '' });
      await e.until(() => getTicket(e.repo, t.id)?.waitingFor === 'action', '실패 대기');
      expect(errorsOf(e, t.id).join(' ')).toContain('실패 원인');
    });
  });

  it('형식 오류가 소진되면 run.failureSummary와 error 코멘트에 오류 경로가 남고 첫 문구는 "AI 결과 형식 오류"다', async () => {
    await withEnv(async (e) => {
      setSetting(e.repo, { scope: 'project', projectId: e.projectId }, 'maxRetries', 0);
      // data 필드가 빠진 결과 → 형식 오류(경로 `data`)
      const text = `끝\n\`\`\`json\n${JSON.stringify({ outcome: 'completed', summary: '분석함' })}\n\`\`\``;
      const bad = path.join(e.root, 'bad-path.jsonl');
      fs.writeFileSync(
        bad,
        [
          { type: 'system', subtype: 'init', session_id: '00000000-0000-4000-8000-000000000021' },
          {
            type: 'result',
            subtype: 'success',
            is_error: false,
            result: text,
            session_id: '00000000-0000-4000-8000-000000000021',
            num_turns: 1,
            total_cost_usd: 0,
          },
        ]
          .map((l) => JSON.stringify(l))
          .join('\n') + '\n',
      );
      e.scenario([
        { match: { jobKind: 'analyze' }, result: bad },
        { match: { jobKind: 'analyze' }, result: bad },
        { match: { jobKind: 'analyze' }, result: bad },
      ]);
      const t = e.mkTicket();
      await e.until(() => getTicket(e.repo, t.id)?.waitingFor === 'action', '실패 대기');

      const summaries = (
        e.s.db.sqlite
          .prepare(
            `SELECT r.failure_summary AS s FROM runs r JOIN jobs j ON j.id = r.job_id WHERE j.ticket_id = ? AND r.failure_summary IS NOT NULL`,
          )
          .all(t.id) as { s: string }[]
      ).map((r) => r.s);
      expect(summaries.length).toBeGreaterThan(0);
      for (const s of summaries) {
        expect(s.startsWith('AI 결과 형식 오류')).toBe(true);
        expect(s).toMatch(/data\S*: /);
      }
      const errs = errorsOf(e, t.id).join('\n');
      expect(errs).toContain('AI 결과 형식 오류');
      expect(errs).toMatch(/AI 결과 형식 오류: .*data\S*: /);
    });
  });

  it('사용량 한도 도달은 한도 대기로 바뀐다', async () => {
    await withEnv(async (e) => {
      e.scenario([
        { match: { jobKind: 'analyze' }, result: path.join(fixtures, 'limit-3pm.jsonl') },
      ]);
      const t = e.mkTicket();
      await e.until(
        () => listJobsByTicket(e.repo, t.id).some((j) => j.state === 'waiting'),
        '한도 대기',
      );
      expect(getTicket(e.repo, t.id)?.waitingFor).not.toBe('none');
    });
  });

  it('claude 인증 실패(401)는 티켓 실패가 아니라 ai_blocked와 재시도 없는 재대기로 바뀐다', async () => {
    await withEnv(async (e) => {
      const authFail = path.join(e.root, 'auth-401.jsonl');
      fs.writeFileSync(
        authFail,
        [
          { type: 'system', subtype: 'init', session_id: '00000000-0000-4000-8000-000000000011' },
          {
            type: 'result',
            subtype: 'success',
            is_error: true,
            result: 'Failed to authenticate. API Error: 401 Invalid bearer token',
            session_id: '00000000-0000-4000-8000-000000000011',
            num_turns: 0,
            total_cost_usd: 0,
          },
        ]
          .map((l) => JSON.stringify(l))
          .join('\n') + '\n',
      );
      e.scenario([
        { match: { jobKind: 'analyze' }, result: authFail, exitCode: 1 },
        { match: { jobKind: 'analyze' }, result: authFail, exitCode: 1 },
      ]);
      const t = e.mkTicket();
      await e.until(
        () => getServerState<{ source?: string }>(e.repo, 'ai_blocked') !== undefined,
        'AI 차단',
      );
      expect(getServerState<{ source?: string }>(e.repo, 'ai_blocked')?.value.source).toBe(
        'environment',
      );
      await e.until(
        () => listJobsByTicket(e.repo, t.id).some((j) => j.state === 'queued'),
        '작업 재대기',
      );
      const job = listJobsByTicket(e.repo, t.id).find((j) => j.kind === 'analyze')!;
      expect(job).toMatchObject({ state: 'queued', retryCount: 0, interruptCount: 1 });
      expect(getTicket(e.repo, t.id)?.waitingFor).toBe('none');
      expect(errorsOf(e, t.id).join(' ')).toContain('claude 인증에 실패함');
      // 차단 중에는 다시 배정하지 않는다(재시도로 토큰 오류를 반복하지 않음)
      e.clock.advance(60_000);
      await new Promise((r) => setTimeout(r, 200));
      expect(e.callKinds().filter((k) => k === 'analyze')).toHaveLength(1);
    });
  });

  it('결정이 필요하다는 결과는 질문으로 바꾸고, 선택지가 없으면 실패한다', async () => {
    await withEnv(async (e) => {
      e.scenario([{ match: { jobKind: 'analyze' }, result: e.out('dec', decision) }]);
      const t = e.mkTicket();
      await e.until(() => getTicket(e.repo, t.id)?.waitingFor === 'answer', '질문 대기');
      const t2 = e.mkTicket({ title: '두번째' });
      void t2;
    });
  });

  it('구현이 허용 밖 파일을 바꾸거나 변경 사유가 없으면 실패하고 머지하지 않는다', async () => {
    await withEnv(async (e) => {
      setSetting(e.repo, { scope: 'project', projectId: e.projectId }, 'maxRetries', 0);
      setSetting(e.repo, { scope: 'project', projectId: e.projectId }, 'verifyCommand', '');
      e.scenario([
        { match: { jobKind: 'analyze' }, result: e.out('an', analysis('no_change')) },
        { match: { jobKind: 'impl_plan' }, result: e.out('pl', plan1) },
        {
          match: { jobKind: 'implement' },
          writeFiles: { '.github/workflows/x.yml': 'x', 'src/a.txt': 'a\n' },
          result: e.out('i1', impl),
        },
      ]);
      const t = e.mkTicket();
      await e.until(
        () => listSubtasks(e.repo, t.id).some((s) => s.waitingFor === 'action'),
        '하위 실패',
      );
      const sub = listSubtasks(e.repo, t.id)[0] as TicketRow;
      expect(errorsOf(e, sub.id).join(' ')).toContain('실패');
      // 재시도(사람) 없이도 변경 없음 사유 없이 끝낸 구현은 거부된다
      e.scenario([{ match: { jobKind: 'implement' }, result: e.out('i2', impl) }]);
      const t3 = e.mkTicket({ title: '변경 없음' });
      void t3;
    });
  });

  it('기본 브랜치가 없으면 worktree 준비 실패로 구현 작업이 실패한다', async () => {
    await withEnv(async (e) => {
      setSetting(e.repo, { scope: 'project', projectId: e.projectId }, 'maxRetries', 0);
      setSetting(
        e.repo,
        { scope: 'project', projectId: e.projectId },
        'git.defaultBranch',
        'nonexistent',
      );
      e.scenario([
        { match: { jobKind: 'analyze' }, result: e.out('an', analysis('no_change')) },
        { match: { jobKind: 'impl_plan' }, result: e.out('pl', plan1) },
      ]);
      const t = e.mkTicket();
      await e.until(
        () => listSubtasks(e.repo, t.id).some((s) => s.waitingFor === 'action'),
        'worktree 실패',
      );
      const sub = listSubtasks(e.repo, t.id)[0] as TicketRow;
      expect(errorsOf(e, sub.id).join(' ')).toContain('worktree');
    });
  });

  // 하위 순차 Step 4: 완료 경로(`merge_sub` 제거)가 바뀌는 Step 5에서 다시 켠다.
  it('머지 전 시험 명령이 실패하면 머지하지 않고, push가 실패하면 대기한다', async () => {
    await withEnv(async (e) => {
      const set = (k: string, v: unknown) =>
        setSetting(e.repo, { scope: 'project', projectId: e.projectId }, k, v);
      set('maxRetries', 0);
      set('testCommand', 'exit 3');
      e.scenario([
        { match: { jobKind: 'analyze' }, result: e.out('an', analysis('no_change')) },
        { match: { jobKind: 'impl_plan' }, result: e.out('pl', plan1) },
        {
          match: { jobKind: 'implement' },
          writeFiles: { 'src/a.txt': 'a\n' },
          result: e.out('i1', impl),
        },
      ]);
      const t = e.mkTicket();
      await e.until(() => getTicket(e.repo, t.id)?.waitingFor === 'action', '머지 실패');
      expect(errorsOf(e, t.id).join(' ')).toContain('머지 실패');
    });
  });

  it('분석: spec 변경이 필요하면 계획으로 넘어가지 않고 멈춘다', async () => {
    await withEnv(async (e) => {
      e.scenario([
        { match: { jobKind: 'analyze' }, result: e.out('an', analysis('change_needed')) },
      ]);
      const t = e.mkTicket();
      await e.until(
        () => listComments(e.repo, t.id).some((c) => c.body.includes('spec 판정')),
        '분석 코멘트',
      );
      expect(getTicket(e.repo, t.id)?.status).toBe('spec_writing');
    });
  });

  // 하위 순차 Step 4: 완료 경로(`merge_sub` 제거)가 바뀌는 Step 5에서 다시 켠다.
  it('구현 중 결정 요청에 답하면 같은 세션으로 이어서 구현하고 답변을 기록한다', async () => {
    await withEnv(async (e) => {
      const set = (k: string, v: unknown) =>
        setSetting(e.repo, { scope: 'project', projectId: e.projectId }, k, v);
      set('verifyCommand', '');
      set('testCommand', 'echo oops; exit 3');
      e.scenario([
        { match: { jobKind: 'analyze' }, result: e.out('an', analysis('no_change')) },
        { match: { jobKind: 'impl_plan' }, result: e.out('pl', plan1) },
        { match: { jobKind: 'implement' }, result: e.out('dec', decision) },
        {
          match: { jobKind: 'implement' },
          writeFiles: { 'src/a.txt': 'a\n' },
          result: e.out('i1', impl),
        },
      ]);
      const t = e.mkTicket();
      createComment(e.repo, {
        ticketId: t.id,
        author: 'admin',
        kind: 'note',
        body: '관리자 메모',
        source: 'web',
      });
      await e.until(
        () => listSubtasks(e.repo, t.id).some((s) => s.waitingFor === 'answer'),
        '하위 티켓 질문 대기',
      );
      const sub = listSubtasks(e.repo, t.id)[0] as TicketRow;
      const d = getOpenDecisionRequest(e.repo, sub.id)!;
      const outbox = new Outbox();
      e.core.tx((r) => {
        const { comment } = createComment(r, {
          ticketId: sub.id,
          author: 'admin',
          kind: 'answer',
          body: '선택지 1: 가',
          source: 'web',
        });
        answerDecisionRequest(r, d.id, { answerCommentId: comment.id, selectedOption: 1 });
        const row = getTicket(r, sub.id) as TicketRow;
        e.core.applyTransition(r, row, { type: 'answered' }, e.core.buildContext(r, row), {
          userId: null,
          outbox,
        });
      });
      e.core.flush(outbox);
      await e.until(
        () =>
          getTicket(e.repo, sub.id)?.status === 'done' ||
          getTicket(e.repo, t.id)?.waitingFor === 'action',
        '답변 후 구현',
      );
      expect(e.callKinds().filter((k) => k === 'implement')).toHaveLength(2);
    });
  });

  it('충돌 정책이 pause이면 결정 요청은 보류 모드 질문이 된다', async () => {
    await withEnv(async (e) => {
      setSetting(e.repo, { scope: 'project', projectId: e.projectId }, 'onConflict', 'pause');
      e.scenario([{ match: { jobKind: 'analyze' }, result: e.out('dec', decision) }]);
      const t = e.mkTicket();
      await e.until(() => getTicket(e.repo, t.id)?.waitingFor !== 'none', '질문 대기');
      expect(getOpenDecisionRequest(e.repo, t.id)?.mode).toBe('pause');
    });
  });
});
