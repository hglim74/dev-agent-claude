import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { ClaudeCliAdapter } from '../../src/adapters/ai/index.js';
import { SystemClock } from '../../src/adapters/host/clock.js';
import { UlidGen } from '../../src/adapters/host/id-gen.js';
import { SystemProcessTable } from '../../src/adapters/host/process-table.js';
import { FakeNotifier } from '../../src/adapters/host/sd-notify.js';
import { SystemSpawner } from '../../src/adapters/process/spawn.js';
import { loadClaudeEnv } from '../../src/config/claude-env.js';
import { Masker, type ServerEnv } from '../../src/config/index.js';
import { defaultConfigDir } from '../../src/config/server-env.js';
import {
  createProject,
  createTicket,
  getTicket,
  setSetting,
  type RepoDeps,
  type TicketRow,
} from '../../src/db/repos/index.js';
import { startServer, type RunningServer } from '../../src/main.js';
import { buildProductionStartOptions } from '../../src/production-options.js';
import { Outbox, TicketCore } from '../../src/workflows/ticket-core.js';

// 실호스트 구현·검증·머지 단계 리허설의 본체. 실행은 scripts/rehearse-pipeline.sh를 쓴다(사용법·판정 기준은 그 파일 머리 주석).
// 운영 DB·DATA_ROOT·서비스는 건드리지 않고 임시 폴더의 메모리 DB·임시 git 저장소에서만 일한다.

type Mode = 'fake' | 'real';

interface Args {
  mode: Mode;
  port: number;
  timeoutSec: number;
  keep: boolean;
  configDir: string;
}

function parseArgs(argv: string[]): Args {
  const a: Args = {
    mode: 'fake',
    port: 20110,
    timeoutSec: 0,
    keep: false,
    configDir: defaultConfigDir(),
  };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k === '--mode') a.mode = argv[++i] === 'real' ? 'real' : 'fake';
    else if (k === '--port') a.port = Number(argv[++i]);
    else if (k === '--timeout') a.timeoutSec = Number(argv[++i]);
    else if (k === '--config-dir') a.configDir = String(argv[++i]);
    else if (k === '--keep') a.keep = true;
    else throw new Error(`알 수 없는 옵션: ${k}`);
  }
  if (!(a.port >= 20100 && a.port <= 20199)) {
    throw new Error(`시험 서버 포트는 20100~20199만 쓴다: ${a.port}`);
  }
  if (!(a.timeoutSec > 0)) a.timeoutSec = a.mode === 'real' ? 1800 : 120;
  return a;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

const fakeClaudeDir = path.resolve(import.meta.dirname, '../fakes/bin');
const KINDS = ['analyze', 'impl_plan', 'implement', 'merge_sub', 'merge'] as const;

/** 가짜 claude가 내보내는 stream-json 파일 */
function stream(file: string, payload: unknown): string {
  const sid = '00000000-0000-4000-8000-000000000001';
  const text = `완료했습니다.\n\`\`\`json\n${JSON.stringify(payload)}\n\`\`\``;
  const lines = [
    { type: 'system', subtype: 'init', session_id: sid },
    {
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: text,
      session_id: sid,
      num_turns: 1,
      total_cost_usd: 0.01,
    },
  ];
  fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  return file;
}

function fakeScenario(tmp: string): unknown[] {
  const analysis = {
    outcome: 'completed',
    summary: '분석했습니다.',
    data: {
      causeSummary: '파일 누락',
      impactScope: 'src',
      specVerdict: 'no_change',
      verdictReason: '코드 결함이며 spec 서술은 그대로다.',
    },
  };
  const item = (seq: number, file: string, dependsOn: number[], role: string) => ({
    seq,
    title: `${file} 만들기`,
    detail: `${file}를 만든다.`,
    dependsOn,
    role,
    changeFiles: [file],
  });
  const plan = {
    outcome: 'completed',
    summary: '두 항목으로 나눴습니다.',
    data: {
      items: [
        item(1, 'src/a.txt', [], 'impl_backend'),
        item(2, 'src/b.txt', [1], 'reviewer_tester'),
      ],
    },
  };
  const impl = { outcome: 'completed', summary: '구현했습니다.', data: {} };
  return [
    { match: { jobKind: 'analyze' }, result: stream(path.join(tmp, 'analyze.jsonl'), analysis) },
    { match: { jobKind: 'impl_plan' }, result: stream(path.join(tmp, 'plan.jsonl'), plan) },
    {
      match: { jobKind: 'implement' },
      writeFiles: { 'src/a.txt': 'a\n' },
      result: stream(path.join(tmp, 'impl1.jsonl'), impl),
    },
    {
      match: { jobKind: 'implement' },
      writeFiles: { 'src/b.txt': 'b\n' },
      result: stream(path.join(tmp, 'impl2.jsonl'), impl),
    },
  ];
}

/** deploy/devserver.service의 PATH(systemd와 같은 조건). 읽지 못하면 null */
function systemdPath(): string | null {
  try {
    const unit = fs.readFileSync(
      path.resolve(import.meta.dirname, '../../../../deploy/devserver.service'),
      'utf8',
    );
    const m = /^Environment=PATH=(.+)$/m.exec(unit);
    return m ? (m[1] as string).trim() : null;
  } catch {
    return null;
  }
}

interface StageResult {
  name: string;
  ok: boolean;
  detail: string;
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  const real = args.mode === 'real';
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'devserver-rehearsal-'));
  fs.chmodSync(tmp, 0o700);
  const masker = new Masker();
  const out = (s: string): void => {
    process.stdout.write(masker.maskSafe(s) + '\n');
  };
  const stages: StageResult[] = [];
  let server: RunningServer | null = null;
  const savedEnv = { HOME: process.env.HOME, PATH: process.env.PATH };
  let exitCode = 1;
  try {
    out(`[리허설] 모드=${args.mode} 임시 폴더=${tmp} 포트=${args.port}`);
    const env: ServerEnv = {
      PORT: args.port,
      DATA_ROOT: path.join(tmp, 'data'),
      PUBLIC_ORIGIN: 'https://dev.example.test',
      CLIENT_IP_HEADER: 'x-forwarded-for',
      LOG_LEVEL: 'info',
      SESSION_SECRET: Buffer.alloc(32, 7).toString('base64'),
      VAPID_PUBLIC_KEY: 'pub',
      VAPID_PRIVATE_KEY: 'priv',
      VAPID_SUBJECT: 'mailto:a@b.test',
      SYSTEM_REPO_PATH: path.join(tmp, 'sys'),
    };

    // 임시 origin(bare)과 작업 저장소. git 신원은 저장소 설정으로만 둔다.
    const bare = path.join(tmp, 'origin.git');
    git(tmp, 'init', '--bare', '-q', '-b', 'main', bare);
    const dir = path.join(tmp, 'proj');
    git(tmp, 'clone', '-q', bare, dir);
    git(dir, 'config', 'user.name', 'rehearsal');
    git(dir, 'config', 'user.email', 'rehearsal@example.invalid');
    git(dir, 'checkout', '-q', '-b', 'main');
    fs.writeFileSync(path.join(dir, 'README.md'), '# rehearsal\n');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'chore: seed');
    git(dir, 'push', '-q', 'origin', 'HEAD:main');

    const clock = new SystemClock();
    const ids = new UlidGen(clock);
    let startOpts: Partial<Parameters<typeof startServer>[0]>;
    let verifyCommand: string;
    if (real) {
      // 운영과 같은 조건: systemd 유닛의 PATH, 실제 claude, bwrap P-AI, claude.env(읽기만, 복사하지 않음)
      const p = systemdPath();
      if (p) process.env.PATH = p;
      const claudeEnv = loadClaudeEnv(args.configDir, { masker });
      const prod = buildProductionStartOptions(env, { configDir: args.configDir });
      if (!prod.ai) throw new Error(prod.aiConfigError ?? 'AI 어댑터를 만들지 못했습니다');
      startOpts = { ai: prod.ai };
      verifyCommand = 'test -f src/hello.txt';
      out(
        `[리허설] PATH=${process.env.PATH} claude.env 항목 ${Object.keys(claudeEnv).length}개(값은 출력하지 않음)`,
      );
    } else {
      const gitHome = path.join(tmp, 'githome');
      fs.mkdirSync(gitHome, { recursive: true });
      process.env.HOME = gitHome;
      process.env.PATH = [fakeClaudeDir, process.env.PATH ?? ''].join(path.delimiter);
      const scenarioFile = path.join(tmp, 'scenario.json');
      fs.writeFileSync(scenarioFile, JSON.stringify({ calls: fakeScenario(tmp) }));
      const ai = new ClaudeCliAdapter({
        spawner: new SystemSpawner(new SystemProcessTable()),
        clock,
        baseEnv: {
          PATH: process.env.PATH,
          HOME: gitHome,
          CLAUDE_FAKE_SCENARIO: scenarioFile,
          CLAUDE_FAKE_LOG: path.join(tmp, 'calls.jsonl'),
        },
        isRoot: false,
      });
      startOpts = { ai, sandboxGate: false };
      verifyCommand = 'test -f src/a.txt';
    }

    server = await startServer({
      env,
      port: args.port,
      clock,
      ids,
      notifier: new FakeNotifier(),
      dbFile: ':memory:',
      watchdogMs: null,
      masterKey: Buffer.alloc(32, 9),
      milestone: 'M4',
      resourceProbe: {
        read: () =>
          Promise.resolve({
            memoryGiB: 16,
            load: 0.1,
            loadAvg1: 0.1,
            cpuCount: 4,
            diskFreeGb: 100,
            failed: [],
          }),
      },
      homeDir: path.join(tmp, 'home'),
      releaseDir: path.join(tmp, 'home', 'apps', 'devserver'),
      ...startOpts,
    });
    const s = server;
    const repo: RepoDeps = { db: s.db.db, clock, ids };
    const core = new TicketCore({ repo, bus: s.bus, dataRoot: env.DATA_ROOT, milestone: 'M4' });
    const project = createProject(repo, {
      slug: 'rehearsal',
      ticketPrefix: 'REH',
      name: 'Rehearsal',
      stack: 'node',
      folderPath: dir,
      status: 'active',
      createdVia: 'onboarding',
    });
    setSetting(repo, { scope: 'project', projectId: project.id }, 'verifyCommand', verifyCommand);
    const ticket: TicketRow = core.tx((r) => {
      const row = createTicket(r, {
        projectId: project.id,
        type: 'issue',
        title: real ? 'src/hello.txt 추가' : '파일 누락 오류',
        description: real
          ? '저장소에 src/hello.txt 파일을 만들고 내용은 hello 한 줄로 한다. 다른 파일은 바꾸지 않는다. 구현 계획은 항목 1개로 한다.'
          : 'src/a.txt, src/b.txt가 없다.',
        origin: 'admin',
      });
      core.registerJob(r, row);
      return row;
    });
    const outbox = new Outbox();
    outbox.push({
      type: 'ticket.created',
      projectId: project.id,
      ticketId: ticket.id,
      data: {},
    });
    core.flush(outbox);

    // 끝(done)이나 실패 작업이 나올 때까지 기다린다.
    const jobRows = (): { kind: string; state: string }[] =>
      s.db.sqlite
        .prepare(
          `SELECT kind, state FROM jobs WHERE ticket_id = ? OR ticket_id IN (SELECT id FROM tickets WHERE parent_id = ?)`,
        )
        .all(ticket.id, ticket.id) as { kind: string; state: string }[];
    const deadline = Date.now() + args.timeoutSec * 1000;
    let why = '';
    for (;;) {
      const t = getTicket(repo, ticket.id);
      const jobs = jobRows();
      if (t?.status === 'done') break;
      const failed = jobs.find((j) => j.state === 'failed');
      if (failed) {
        why = `${failed.kind} 작업이 실패했다`;
        break;
      }
      if (Date.now() > deadline) {
        why = `${args.timeoutSec}초 안에 끝나지 않았다(티켓 상태 ${t?.status})`;
        break;
      }
      await new Promise((r) => setTimeout(r, 500));
    }
    if (why) out(`[리허설] 중단: ${why}`);

    // 단계별 판정
    const jobs = jobRows();
    for (const kind of KINDS) {
      const mine = jobs.filter((j) => j.kind === kind);
      const bad = mine.filter((j) => j.state === 'failed');
      if (mine.length === 0) stages.push({ name: kind, ok: false, detail: '실행되지 않음' });
      else if (bad.length > 0)
        stages.push({ name: kind, ok: false, detail: `실패 ${bad.length}건` });
      else if (mine.some((j) => j.state !== 'succeeded'))
        stages.push({ name: kind, ok: false, detail: '끝나지 않음' });
      else stages.push({ name: kind, ok: true, detail: `${mine.length}건 성공` });
    }
    // verifyCommand 결과는 implement run 의 verify_exit_code 에 남는다(NULL = 실행 안 함).
    const verify = s.db.sqlite
      .prepare(
        `SELECT r.verify_exit_code AS code FROM runs r JOIN jobs j ON j.id = r.job_id WHERE j.kind = 'implement' AND r.verify_exit_code IS NOT NULL`,
      )
      .all() as { code: number }[];
    stages.push({
      name: 'verifyCommand',
      ok: verify.length > 0 && verify.every((v) => v.code === 0),
      detail: `${verify.length}회 실행(종료 코드 ${verify.map((v) => v.code).join(',') || '없음'})`,
    });
    let commits = 0;
    let mergeOk = false;
    try {
      commits = Number(git(dir, 'rev-list', '--count', '--grep', 'Ticket:', 'main').trim());
      const head = git(dir, 'rev-parse', 'main').trim();
      const parents = git(dir, 'rev-list', '--parents', '-n', '1', head).trim().split(' ');
      mergeOk = parents.length === 3 && git(bare, 'rev-parse', 'main').trim() === head;
    } catch {
      // 아래 판정에서 실패로 표시한다
    }
    stages.push({ name: 'commit', ok: commits > 0, detail: `Ticket trailer 커밋 ${commits}개` });
    stages.push({
      name: 'merge 결과',
      ok: mergeOk,
      detail: mergeOk
        ? 'main이 --no-ff 머지 커밋이고 origin과 같다'
        : 'main 머지 커밋·origin 반영 없음',
    });
    stages.push({
      name: '티켓 done',
      ok: getTicket(repo, ticket.id)?.status === 'done',
      detail: `상태 ${getTicket(repo, ticket.id)?.status}`,
    });

    // 실패 요약: run 실패 사유·stderr 끝부분·오류 코멘트(비밀은 가림)
    const anyFail = stages.some((x) => !x.ok);
    if (anyFail) {
      const runs = s.db.sqlite
        .prepare(
          `SELECT r.status, r.exit_code AS exitCode, r.failure_summary AS fs, r.log_dir AS logDir, j.kind FROM runs r JOIN jobs j ON j.id = r.job_id WHERE r.status NOT IN ('succeeded','running')`,
        )
        .all() as {
        status: string;
        exitCode: number | null;
        fs: string | null;
        logDir: string;
        kind: string;
      }[];
      for (const r of runs) {
        out(`  [run 실패] ${r.kind} status=${r.status} exit=${r.exitCode} 사유=${r.fs ?? '-'}`);
        try {
          const err = fs.readFileSync(path.join(r.logDir, 'stderr.log'), 'utf8').trim();
          if (err) out(`    stderr 끝: ${err.slice(-600).replace(/\n/g, '\n      ')}`);
        } catch {
          // 로그가 없으면 건너뜀
        }
      }
      const errs = s.db.sqlite
        .prepare(`SELECT body FROM comments WHERE kind = 'error' ORDER BY rowid LIMIT 5`)
        .all() as { body: string }[];
      for (const e of errs) out(`  [오류 코멘트] ${e.body.slice(0, 600)}`);
    }

    out('');
    out('[리허설 결과]');
    for (const x of stages) out(`  ${x.ok ? '통과' : '실패'}  ${x.name}: ${x.detail}`);
    exitCode = anyFail ? 1 : 0;
    out(exitCode === 0 ? '[리허설] 모든 단계 통과' : '[리허설] 실패 단계가 있다');
  } catch (e) {
    out(`[리허설] 오류: ${(e as Error).message}`);
    exitCode = 1;
  } finally {
    if (server) {
      try {
        await server.stop();
      } catch (e) {
        out(`[리허설] 서버 종료 오류: ${(e as Error).message}`);
      }
    }
    process.env.HOME = savedEnv.HOME;
    process.env.PATH = savedEnv.PATH;
    // 임시 폴더 삭제: mkdtemp로 만든 이름과 위치가 맞을 때만 지운다.
    const safe =
      path.dirname(tmp) === os.tmpdir() &&
      path.basename(tmp).startsWith('devserver-rehearsal-') &&
      tmp.length > '/tmp/'.length + 20;
    if (args.keep) out(`[리허설] --keep: 임시 폴더를 남겼다(${tmp}). 비밀은 들어 있지 않다`);
    else if (safe) fs.rmSync(tmp, { recursive: true, force: true });
    else out(`[리허설] 임시 폴더 경로가 이상해 지우지 않았다: ${tmp}`);
  }
  return exitCode;
}

main().then(
  (code) => process.exit(code),
  (e: unknown) => {
    process.stderr.write(`리허설 실패: ${(e as Error).message}\n`);
    process.exit(1);
  },
);
