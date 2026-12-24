import { appendFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { Masker, StreamMasker } from '../../config/secrets/mask.js';
import type { Clock, TimerHandle } from '../host/clock.js';
import { TERM_GRACE_MS, type Spawner, type SpawnedProcess } from '../process/spawn.js';
import {
  buildClaudeArgs,
  buildClaudeEnv,
  type BuildClaudeArgsInput,
  type PermissionStrategy,
} from './build-claude-args.js';
import { StreamJsonParser, emptySummary, type StreamSummary } from './stream-parser.js';

// 08 4.2~4.5절·02 8.1절: `claude` CLI를 띄우고 stream-json을 읽는 어댑터. 외부 spawn은 이 계층에서만 한다.
// 판정·재시도·세션 DB 기록은 엔진(Step 17)이 하고, 여기서는 호출자가 넘긴 콜백(`onBeforeSpawn`·`onSpawned`)으로 알린다.

/** run 전체 시간 상한(빌드 슬롯 대기·검증 명령 시간 제외) */
export const RUN_TIMEOUT_MS = 120 * 60_000;
/** stdout 무출력 상한 */
export const NO_OUTPUT_TIMEOUT_MS = 30 * 60_000;
/** 진행 코멘트 간격 */
export const PROGRESS_INTERVAL_MS = 10 * 60_000;

export type AiOutcome =
  | 'exited'
  | 'timed_out_run' // 실행 시간 초과
  | 'timed_out_no_output' // 응답 없음
  | 'aborted'; // 호출자가 signal로 중단(중지·취소·서버 종료·자원 일시정지)

export interface AiRunRequest {
  runId: string;
  /** `<dataRoot>/logs/runs/<run-id>` */
  logDir: string;
  /** 티켓 worktree 또는 프로젝트 폴더(INH-01) */
  cwd: string;
  prompt: string;
  sessionId: string;
  resume: boolean;
  jsonSchema?: string | object | null;
  maxTurns?: number | null;
  permissionStrategy: PermissionStrategy;
  allowedTools?: readonly string[];
  model?: string | null;
  fallbackModel?: string | null;
  maxBudgetUsd?: number | null;
  readOnly?: boolean;
  addDirs?: readonly string[];
  /** run 전체·무출력 제한 재정의(미팅 run은 120초·60초, 08 13.6절). 없으면 어댑터 기본값 */
  runTimeoutMs?: number;
  noOutputTimeoutMs?: number;
  portSlot?: number | null;
  /** `claude.env`의 인증 토큰 등 */
  claudeEnv?: Record<string, string>;
  /** 이미 `--max-turns`를 거부한 CLI(`server_state.max_turns_unsupported`)면 처음부터 생략 */
  maxTurnsUnsupported?: boolean;
  signal?: AbortSignal;
  /** spawn 직전(세션 ID를 `ai_sessions`에 저장하는 시점) */
  onBeforeSpawn?(info: { sessionId: string; args: readonly string[] }): void | Promise<void>;
  /** spawn 직후(PID·PGID·시작 시각을 `runs`에 기록하는 시점). 프로세스 핸들로 신호도 보낼 수 있다 */
  onSpawned?(proc: SpawnedProcess): void | Promise<void>;
  /** 실행 10분마다 */
  onProgress?(info: { elapsedMs: number; turns: number; lastTool: string | null }): void;
}

export interface AiRunResult {
  outcome: AiOutcome;
  exitCode: number | null;
  signal: string | null;
  summary: StreamSummary;
  stderrTail: string;
  /** `--max-turns`를 CLI가 거부해 옵션 없이 다시 실행했다(재시도 횟수 미소모, 호출자가 상태 기록) */
  maxTurnsRejected: boolean;
  pid: number | null;
  pgid: number | null;
  startTicks: number | null;
  startedAt: number;
  endedAt: number;
  effectivePermissionStrategy: PermissionStrategy;
  downgradedFromBypass: boolean;
}

export interface AiAdapter {
  run(req: AiRunRequest): Promise<AiRunResult>;
}

export interface ClaudeAdapterOptions {
  spawner: Spawner;
  clock: Clock;
  /** 비밀값 마스킹(SEC-32). 로그 파일에만 적용하고 파서에는 원문을 준다 */
  masker?: Masker;
  /** `claude` 실행 파일 이름(기본 PATH의 `claude`) */
  command?: string;
  /** 서버 환경(기본 `process.env`) */
  baseEnv?: Record<string, string | undefined>;
  /** 서버가 root인가(기본 `process.getuid() === 0`) */
  isRoot?: boolean;
  /**
   * 샌드박스 래퍼(SEC-17). `bwrap` 인자 조립은 보안 단계에서 만들어 주입한다.
   * 없으면 `claude`를 그대로 실행한다(시험용).
   */
  wrapCommand?(cmd: {
    command: string;
    args: string[];
    cwd: string;
    /** 서버가 허용 목록으로 만든 환경(샌드박스 `--setenv`용) */
    env: Record<string, string>;
    /** 이번 run 요청 정보(샌드박스 명세 조립용). 시험의 직접 호출에서는 없을 수 있다 */
    run?: { logDir: string; readOnly?: boolean; addDirs?: readonly string[] };
  }): {
    command: string;
    args: string[];
  };
  /** 요청에 `claudeEnv`가 없을 때 쓰는 기본 인증 환경(`claude.env`). 요청 값이 우선 */
  defaultClaudeEnv?: Record<string, string>;
  runTimeoutMs?: number;
  noOutputTimeoutMs?: number;
  progressIntervalMs?: number;
}

const STDERR_TAIL_CHARS = 4000;
const MAX_TURNS_REJECT_RE = /unknown option.{0,5}--max-turns/i;

export class ClaudeCliAdapter implements AiAdapter {
  private readonly masker: Masker;
  private readonly command: string;
  private readonly isRoot: boolean;

  constructor(private readonly opts: ClaudeAdapterOptions) {
    this.masker = opts.masker ?? new Masker();
    this.command = opts.command ?? 'claude';
    this.isRoot = opts.isRoot ?? (typeof process.getuid === 'function' && process.getuid() === 0);
  }

  async run(req: AiRunRequest): Promise<AiRunResult> {
    let omitMaxTurns = req.maxTurnsUnsupported === true;
    let rejected = false;
    for (let attempt = 0; ; attempt++) {
      const r = await this.runOnce(req, omitMaxTurns);
      const canRetry =
        attempt === 0 &&
        !omitMaxTurns &&
        req.maxTurns != null &&
        r.outcome === 'exited' &&
        r.exitCode !== 0 &&
        !r.summary.sawResponseEvent &&
        MAX_TURNS_REJECT_RE.test(r.stderrTail);
      if (!canRetry) return { ...r, maxTurnsRejected: rejected };
      rejected = true;
      omitMaxTurns = true;
    }
  }

  private async runOnce(
    req: AiRunRequest,
    omitMaxTurns: boolean,
  ): Promise<Omit<AiRunResult, 'maxTurnsRejected'>> {
    const { clock } = this.opts;
    const built = buildClaudeArgs({
      sessionId: req.sessionId,
      resume: req.resume,
      jsonSchema: req.jsonSchema,
      maxTurns: omitMaxTurns ? null : req.maxTurns,
      permissionStrategy: req.permissionStrategy,
      allowedTools: req.allowedTools,
      model: req.model,
      fallbackModel: req.fallbackModel,
      maxBudgetUsd: req.maxBudgetUsd,
      readOnly: req.readOnly,
      addDirs: req.addDirs,
      isRoot: this.isRoot,
    } satisfies BuildClaudeArgsInput);

    mkdirSync(req.logDir, { recursive: true, mode: 0o700 });
    const file = (n: string): string => path.join(req.logDir, n);
    // 같은 run의 재실행(--max-turns 생략)은 로그를 새로 쓴다.
    rmSync(file('stream.jsonl'), { force: true });
    rmSync(file('stderr.log'), { force: true });
    writeFileSync(file('prompt.md'), this.masker.maskSafe(req.prompt), { mode: 0o600 });
    writeFileSync(
      file('args.json'),
      `${JSON.stringify(
        built.args.map((a) => this.masker.maskSafe(a)),
        null,
        2,
      )}\n`,
      {
        mode: 0o600,
      },
    );
    writeFileSync(file('stream.jsonl'), '', { mode: 0o600 });
    writeFileSync(file('stderr.log'), '', { mode: 0o600 });

    const parser = new StreamJsonParser();
    const outMask = new StreamMasker(this.masker, {});
    const errMask = new StreamMasker(this.masker, {});
    let stderrTail = '';
    const startedAt = clock.now();

    let proc: SpawnedProcess | null = null;
    let outcome: AiOutcome = 'exited';
    const timers: TimerHandle[] = [];
    const t: { noOutput: TimerHandle | null; term: TimerHandle | null } = {
      noOutput: null,
      term: null,
    };
    let terminating = false;

    const terminate = (why: AiOutcome): void => {
      if (terminating || !proc) return;
      terminating = true;
      outcome = why;
      // 08 4.5절: SIGTERM → 20초 → SIGKILL
      proc.kill('SIGTERM');
      t.term = clock.setTimer(() => {
        proc?.kill('SIGKILL');
      }, TERM_GRACE_MS);
    };

    const armNoOutput = (): void => {
      t.noOutput?.cancel();
      t.noOutput = clock.setTimer(
        () => terminate('timed_out_no_output'),
        req.noOutputTimeoutMs ?? this.opts.noOutputTimeoutMs ?? NO_OUTPUT_TIMEOUT_MS,
      );
    };

    const onAbort = (): void => terminate('aborted');
    try {
      await req.onBeforeSpawn?.({ sessionId: req.sessionId, args: built.args });
      if (req.signal?.aborted) {
        return this.result('aborted', null, null, emptySummary(), '', null, startedAt, built);
      }
      const env = buildClaudeEnv({
        base: this.opts.baseEnv ?? process.env,
        claudeEnv: { ...this.opts.defaultClaudeEnv, ...req.claudeEnv },
        portSlot: req.portSlot,
      });
      const wrapped = this.opts.wrapCommand
        ? this.opts.wrapCommand({
            command: this.command,
            args: built.args,
            cwd: req.cwd,
            env,
            run: { logDir: req.logDir, readOnly: req.readOnly, addDirs: req.addDirs },
          })
        : { command: this.command, args: built.args };
      proc = await this.opts.spawner.spawn({
        command: wrapped.command,
        args: wrapped.args,
        cwd: req.cwd,
        env,
        stdin: req.prompt,
        onStdout: (chunk) => {
          armNoOutput();
          parser.write(chunk);
          // 원본은 수신 즉시 파일에 덧붙인다(마스킹 후)
          const masked = outMask.write(chunk);
          if (masked) appendFileSync(file('stream.jsonl'), masked);
        },
        onStderr: (chunk) => {
          const masked = errMask.write(chunk);
          if (!masked) return;
          appendFileSync(file('stderr.log'), masked);
          stderrTail = (stderrTail + masked).slice(-STDERR_TAIL_CHARS);
        },
      });
      armNoOutput();
      timers.push(
        clock.setTimer(
          () => terminate('timed_out_run'),
          req.runTimeoutMs ?? this.opts.runTimeoutMs ?? RUN_TIMEOUT_MS,
        ),
      );
      const every = this.opts.progressIntervalMs ?? PROGRESS_INTERVAL_MS;
      const scheduleProgress = (): void => {
        timers.push(
          clock.setTimer(() => {
            if (terminating) return;
            req.onProgress?.({
              elapsedMs: clock.now() - startedAt,
              turns: parser.summary.turns,
              lastTool: parser.summary.lastTool,
            });
            scheduleProgress();
          }, every),
        );
      };
      if (req.onProgress) scheduleProgress();

      await req.onSpawned?.(proc);

      if (req.signal) {
        if (req.signal.aborted) onAbort();
        else req.signal.addEventListener('abort', onAbort, { once: true });
      }

      const exit = await proc.exited;
      const tail = outMask.flush();
      if (tail) appendFileSync(file('stream.jsonl'), tail);
      const errRest = errMask.flush();
      if (errRest) {
        appendFileSync(file('stderr.log'), errRest);
        stderrTail = (stderrTail + errRest).slice(-STDERR_TAIL_CHARS);
      }
      const summary = parser.end();
      const res = this.result(
        outcome,
        exit.code,
        exit.signal,
        summary,
        stderrTail,
        proc,
        startedAt,
        built,
      );
      writeFileSync(
        file('result.json'),
        this.masker.maskSafe(`${JSON.stringify(res, null, 2)}\n`),
        {
          mode: 0o600,
        },
      );
      return res;
    } finally {
      req.signal?.removeEventListener('abort', onAbort);
      t.noOutput?.cancel();
      t.term?.cancel();
      for (const t of timers) t.cancel();
    }
  }

  private result(
    outcome: AiOutcome,
    exitCode: number | null,
    signal: string | null,
    summary: StreamSummary,
    stderrTail: string,
    proc: SpawnedProcess | null,
    startedAt: number,
    built: { effectivePermissionStrategy: PermissionStrategy; downgradedFromBypass: boolean },
  ): Omit<AiRunResult, 'maxTurnsRejected'> {
    return {
      outcome,
      exitCode,
      signal,
      summary,
      stderrTail,
      pid: proc?.pid ?? null,
      pgid: proc?.pgid ?? null,
      startTicks: proc?.startTicks ?? null,
      startedAt,
      endedAt: this.opts.clock.now(),
      effectivePermissionStrategy: built.effectivePermissionStrategy,
      downgradedFromBypass: built.downgradedFromBypass,
    };
  }
}

/** 시험·상위 계층 시험용: 미리 정한 결과를 순서대로 돌려주고 요청을 기록한다. */
export class InMemoryAiAdapter implements AiAdapter {
  readonly requests: AiRunRequest[] = [];
  constructor(private readonly results: Partial<AiRunResult>[] = []) {}

  push(result: Partial<AiRunResult>): void {
    this.results.push(result);
  }

  async run(req: AiRunRequest): Promise<AiRunResult> {
    this.requests.push(req);
    const next = this.results.shift() ?? {};
    const now = Date.now();
    return {
      outcome: 'exited',
      exitCode: 0,
      signal: null,
      summary: emptySummary(),
      stderrTail: '',
      maxTurnsRejected: false,
      pid: null,
      pgid: null,
      startTicks: null,
      startedAt: now,
      endedAt: now,
      effectivePermissionStrategy: req.permissionStrategy,
      downgradedFromBypass: false,
      ...next,
    };
  }
}
