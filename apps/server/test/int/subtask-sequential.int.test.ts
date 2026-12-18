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
  addRelation,
  createTicket,
  getTicket,
  getTicketBranch,
  listJobsByTicket,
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

// Step 9(하위 순차): 메인 티켓 병렬·하위 티켓 순차 통합 시험(19 3절) — 가짜 claude·bare 저장소.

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
  const root = path.join(getTestRoot().root, `subtask-seq-${++n}`);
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
  setSetting(repo, { scope: 'project', projectId: project.id }, 'verifyCommand', 'true');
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

const analysis = {
  outcome: 'completed',
  summary: '분석했습니다.',
  data: {
    causeSummary: '원인 요약',
    impactScope: 'src',
    specVerdict: 'no_change',
    verdictReason: '코드 결함이며 spec 서술은 그대로다.',
  },
};
const impl = { outcome: 'completed', summary: '구현했습니다.', data: {} };
const decision = {
  outcome: 'needs_decision',
  summary: '결정 필요',
  decision: {
    stage: 'x',
    summary: '선택이 필요합니다',
    options: [
      { no: 1, text: '가', recommended: true },
      { no: 2, text: '나', recommended: false },
    ],
  },
};
/** 항목 i는 i-1에 의존하는 사슬. 파일은 `src/<tag><i>.txt` */
const chain = (tag: string, count: number) => ({
  outcome: 'completed',
  summary: `${count}개 항목`,
  data: {
    items: Array.from({ length: count }, (_, k) => ({
      seq: k + 1,
      title: `${tag}단계${k + 1}`,
      detail: `src/${tag}${k + 1}.txt를 만든다.`,
      dependsOn: k === 0 ? [] : [k],
      role: 'impl_backend',
      changeFiles: [`src/${tag}${k + 1}.txt`],
    })),
  },
});

const DELAY = 400;

/** 메인 티켓 하나의 시나리오: 분석 → 계획(count개) → 구현(count번, 각자 다른 파일) */
function flowFor(e: Env, tag: string, mark: string, count: number): unknown[] {
  return [
    {
      match: { jobKind: 'analyze', promptIncludes: mark },
      result: e.out(`${tag}-analyze`, analysis),
    },
    {
      match: { jobKind: 'impl_plan', promptIncludes: mark },
      result: e.out(`${tag}-plan`, chain(tag, count)),
    },
    ...Array.from({ length: count }, (_, k) => ({
      match: { jobKind: 'implement', promptIncludes: mark },
      writeFiles: { [`src/${tag}${k + 1}.txt`]: `${tag}${k + 1}\n` },
      delayMs: DELAY,
      result: e.out(`${tag}-impl${k + 1}`, impl),
    })),
  ];
}

const db = (e: Env) => e.s.db.sqlite;

describe('메인 티켓 병렬·하위 티켓 순차 (19 3절, T-SUB-01)', { timeout: 120_000 }, () => {
  it('A·B 하위는 동시에 진행되지만 같은 메인의 하위는 하나씩 plan 순서대로 ticket/A에 쌓이고, C는 A 완료를 기다린다', async () => {
    await withEnv(async (e) => {
      setSetting(e.repo, { scope: 'global' }, 'maxConcurrentRuns', 2, null);
      e.scenario([
        ...flowFor(e, 'a', 'AAAA 티켓', 3),
        ...flowFor(e, 'b', 'BBBB 티켓', 2),
        ...flowFor(e, 'c', 'CCCC 티켓', 1),
      ]);
      const tA = e.mkTicket({ title: 'AAAA 티켓' });
      const tB = e.mkTicket({ title: 'BBBB 티켓' });
      const tC = e.mkTicket({ title: 'CCCC 티켓' });
      addRelation(e.repo, tC.id, tA.id, 'depends_on');

      let maxPerParent = 0;
      let bothParents = false;
      let cStartedEarly = false;
      const sample = (): void => {
        const rows = db(e)
          .prepare(
            `SELECT p.key AS parent, count(*) AS n FROM jobs j
               JOIN tickets t ON t.id = j.ticket_id JOIN tickets p ON p.id = t.parent_id
               WHERE j.state = 'running' AND j.kind IN ('implement','merge_sub') AND t.type = 'subtask'
               GROUP BY p.key`,
          )
          .all() as { parent: string; n: number }[];
        for (const r of rows) maxPerParent = Math.max(maxPerParent, r.n);
        if (rows.length >= 2) bothParents = true;
        // C는 A가 done이 되기 전에는 어떤 작업도 시작하지 못한다
        if (getTicket(e.repo, tA.id)?.status !== 'done') {
          const started = db(e)
            .prepare(
              `SELECT count(*) AS n FROM jobs WHERE ticket_id = ? AND state IN ('running','succeeded')`,
            )
            .get(tC.id) as { n: number };
          if (started.n > 0) cStartedEarly = true;
        }
      };
      await e.until(() => {
        sample();
        return [tA, tB, tC].every((t) => getTicket(e.repo, t.id)?.status === 'done');
      }, 'A·B·C done');

      // 1. 병렬·순차
      expect(bothParents).toBe(true);
      expect(maxPerParent).toBe(1);
      expect(cStartedEarly).toBe(false);
      const subsA = listSubtasks(e.repo, tA.id);
      const subsB = listSubtasks(e.repo, tB.id);
      expect(subsA).toHaveLength(3);
      expect(subsB).toHaveLength(2);
      expect(subsA.map((s) => s.title)).toEqual(['a단계1', 'a단계2', 'a단계3']);
      for (const s of [...subsA, ...subsB]) expect(s.status).toBe('done');

      // 2. 하위 commit은 메인 브랜치 이력에 plan 순서대로 쌓이고 하위 브랜치·merge_sub가 없다
      const trailers = git(e.dir, 'log', '--reverse', '--format=%B', 'main')
        .split('\n')
        .filter((l) => l.startsWith('Ticket: '))
        .map((l) => l.slice('Ticket: '.length).trim());
      const orderOf = (subs: TicketRow[]): string[] =>
        trailers.filter((k) => subs.some((s) => s.key === k));
      const uniq = (a: string[]): string[] => [...new Set(a)];
      expect(uniq(orderOf(subsA))).toEqual(subsA.map((s) => s.key));
      expect(uniq(orderOf(subsB))).toEqual(subsB.map((s) => s.key));
      const refs = git(e.dir, 'for-each-ref', '--format=%(refname)');
      for (const s of [...subsA, ...subsB]) {
        expect(refs).not.toContain(`ticket/${s.key}`);
        expect(getTicketBranch(e.repo, s.id)).toBeUndefined();
      }
      const mergeSub = db(e)
        .prepare(`SELECT count(*) AS n FROM jobs WHERE kind = 'merge_sub'`)
        .get() as {
        n: number;
      };
      expect(mergeSub.n).toBe(0);
      // 메인 티켓마다 기본 브랜치 머지는 1회
      for (const t of [tA, tB, tC]) {
        const merges = listJobsByTicket(e.repo, t.id).filter((j) => j.kind === 'merge');
        expect(merges).toHaveLength(1);
      }
      for (const f of ['a1', 'a2', 'a3', 'b1', 'b2', 'c1']) {
        expect(git(e.dir, 'show', `main:src/${f}.txt`)).toBe(`${f}\n`);
      }

      // 3. C 브랜치는 A 머지를 포함한 기본 브랜치에서 분기
      const brA = getTicketBranch(e.repo, tA.id);
      const brC = getTicketBranch(e.repo, tC.id);
      const aTip = brA?.mergeCommitSha ?? brA?.headCommit;
      expect(aTip).toBeTruthy();
      expect(brC?.baseCommit).toBeTruthy();
      expect(() =>
        git(e.dir, 'merge-base', '--is-ancestor', aTip as string, brC?.baseCommit as string),
      ).not.toThrow();
    });
  });

  it('A의 하위 2가 질문으로 멈추면 하위 3은 앞 단계 대기로 막히고 B는 계속 진행한다', async () => {
    await withEnv(async (e) => {
      setSetting(e.repo, { scope: 'global' }, 'maxConcurrentRuns', 2, null);
      e.scenario([
        {
          match: { jobKind: 'analyze', promptIncludes: 'AAAA 티켓' },
          result: e.out('a-an', analysis),
        },
        {
          match: { jobKind: 'impl_plan', promptIncludes: 'AAAA 티켓' },
          result: e.out('a-pl', chain('a', 3)),
        },
        {
          match: { jobKind: 'implement', promptIncludes: 'AAAA 티켓' },
          writeFiles: { 'src/a1.txt': 'a1\n' },
          delayMs: DELAY,
          result: e.out('a-i1', impl),
        },
        // 하위 2는 결정 질문으로 멈춘다
        {
          match: { jobKind: 'implement', promptIncludes: 'AAAA 티켓' },
          result: e.out('a-i2', decision),
        },
        ...flowFor(e, 'b', 'BBBB 티켓', 2),
      ]);
      const tA = e.mkTicket({ title: 'AAAA 티켓' });
      const tB = e.mkTicket({ title: 'BBBB 티켓' });
      await e.until(
        () => listSubtasks(e.repo, tA.id).some((s) => s.waitingFor === 'answer'),
        'A 하위 2 질문 대기',
      );
      await e.until(() => getTicket(e.repo, tB.id)?.status === 'done', 'B done');

      const [s1, s2, s3] = listSubtasks(e.repo, tA.id) as [TicketRow, TicketRow, TicketRow];
      expect(s1.status).toBe('done');
      expect(s2.waitingFor).toBe('answer');
      // 하위 3은 시작하지 못했다: run·구현 호출이 없다
      expect(listRunsByTicket(e.repo, s3.id)).toHaveLength(0);
      expect(getTicket(e.repo, s3.id)?.status).not.toBe('done');
      const implCalls = e.callKinds().filter((k) => k === 'implement').length;
      // A: 하위 1 + 하위 2(질문) = 2회, B: 2회
      expect(implCalls).toBe(4);
      // 하위 3의 대기 작업은 queued에 남아 있다
      const queued = listJobsByTicket(e.repo, s3.id).filter((j) => j.state === 'queued');
      expect(queued.length).toBeGreaterThan(0);
      expect(getTicket(e.repo, tA.id)?.status).toBe('implementing');
    });
  });
});
