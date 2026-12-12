import type { Clock } from '../adapters/host/clock.js';
import type { ProcessTable } from '../adapters/host/process-table.js';
import {
  clearAllPortSlots,
  clearLimitEvent,
  finishCommandRun,
  finishRun,
  getOpenLimitEvent,
  interruptJobForServer,
  listJobsByState,
  listRunningCommandRuns,
  listRunningJobs,
  listRunningRuns,
  resumeJob,
  setServerState,
  type JobRow,
  type RepoDeps,
} from '../db/repos/index.js';
import type { ModuleLogger } from '../logging/index.js';
import { KILL_GRACE_MS } from './job-runner.js';

// 02 8.3절·08 3.4절: 서버 기동 복구. 새 작업을 배정하기 전에 끝나야 한다.
// 1 "실행 중"으로 남은 run 찾기 → 2 PID+시작 시각이 일치하면 그룹 종료·확인 → 3 run "중단됨" + 티켓 코멘트
// → 4 worktree 미커밋 변경은 건드리지 않음 → 5 작업 `queue_rank=0`(연속 3회면 자동 재개 중지, 재시도 횟수 미소모)
// → 6 한도·답변·자원 대기 복원(`resume_at` 지난 한도는 즉시 해제) → 7 정리·반영 결과 처리(바깥이 `afterJobs`로 연결).

export const MAX_CONSECUTIVE_INTERRUPTS = 3;
const POLL_MS = 200;
const CONFIRM_MS = 5_000;

export interface RecoveryHooks {
  /** 서버 중단으로 작업을 `queued`(또는 3회 연속이라 `waiting`)로 바꾼 뒤: 티켓 전이(T-C-07)와 시스템 코멘트 */
  onServerInterrupted?(job: JobRow, info: { consecutive: number; stopped: boolean }): void;
  /** 한도 해제 시각이 지나 사건을 닫은 뒤, `waiting`(`limit`)이던 작업마다. 없으면 작업을 바로 `queued`로 돌린다. */
  onLimitReleased?(job: JobRow): void;
  /** 7단계: 중단된 디스크 정리 마무리·`update/status.json` 처리 등 */
  afterJobs?(): Promise<void>;
}

export interface RecoveryOptions {
  repo: RepoDeps;
  clock: Clock;
  log: ModuleLogger;
  procs: ProcessTable;
  hooks?: RecoveryHooks;
  graceMs?: number;
  pollMs?: number;
}

export interface RecoveryReport {
  /** 종료한 잔존 프로세스 그룹 */
  killedGroups: number[];
  interruptedRuns: string[];
  interruptedCommands: string[];
  /** `queued`·`queue_rank=0`으로 돌린 작업 */
  requeued: string[];
  /** 연속 3회 중단되어 자동 재개를 멈춘 작업(`waiting`·`action`) */
  stopped: string[];
  limitReleased: boolean;
  /** 원격 상태를 확인하기 전에는 다시 실행하면 안 되는 작업(push·태그·배포 중 중단) */
  remoteCheck: string[];
}

export class RecoveryError extends Error {}

/** 키는 `<접두어><jobId>:<commandRunId>`. 해당 단계의 실행기가 `jobId`로 목록을 읽고 확인 뒤 지운다. */
export const REMOTE_CHECK_KEY_PREFIX = 'recovery.remote_check:';

interface Target {
  pid: number;
  pgid: number;
  startTicks: number | null;
}

export async function recoverOnStartup(o: RecoveryOptions): Promise<RecoveryReport> {
  const { repo, log, procs } = o;
  const hooks = o.hooks ?? {};
  const report: RecoveryReport = {
    killedGroups: [],
    interruptedRuns: [],
    interruptedCommands: [],
    requeued: [],
    stopped: [],
    limitReleased: false,
    remoteCheck: [],
  };
  const runs = listRunningRuns(repo);
  const cmds = listRunningCommandRuns(repo);

  // 2. 잔존 프로세스(서비스 밖에서 개발 모드로 띄운 경우 대비, INH-31): 시작 시각이 같을 때만 같은 프로세스
  const targets = new Map<number, Target>();
  for (const t of [...runs, ...cmds]) {
    if (t.pid === null || t.pgid === null) continue;
    const ticks = await procs.startTicks(t.pid);
    if (ticks === null) continue;
    if (t.procStartTicks === null || ticks !== t.procStartTicks) {
      log.warn('recovery.pid_reused', 'PID가 재사용되어 종료하지 않습니다.', { pid: t.pid });
      continue;
    }
    targets.set(t.pgid, { pid: t.pid, pgid: t.pgid, startTicks: ticks });
  }
  if (targets.size > 0) await killGroups(o, [...targets.keys()], report);

  // 3. run·명령 실행을 "중단됨"으로 확정
  for (const r of runs) {
    if (finishRun(repo, r.id, { status: 'interrupted', interruptReason: 'server' })) {
      report.interruptedRuns.push(r.id);
    }
  }
  for (const c of cmds) {
    if (finishCommandRun(repo, c.id, { status: 'interrupted', interruptReason: 'server' })) {
      report.interruptedCommands.push(c.id);
      if (c.kind === 'git' || c.kind === 'deploy') {
        setServerState(repo, `${REMOTE_CHECK_KEY_PREFIX}${c.jobId}:${c.id}`, {
          commandRunId: c.id,
          kind: c.kind,
        });
        if (!report.remoteCheck.includes(c.jobId)) report.remoteCheck.push(c.jobId);
      }
    }
  }

  // 5. 실행 중이던 작업을 대기열 맨 앞으로(4. worktree의 미커밋 변경은 지우지 않는다)
  for (const job of listRunningJobs(repo)) {
    const res = interruptJobForServer(repo, job.id, MAX_CONSECUTIVE_INTERRUPTS);
    if (!res) continue;
    (res.stopped ? report.stopped : report.requeued).push(job.id);
    try {
      hooks.onServerInterrupted?.(res.job, { consecutive: res.consecutive, stopped: res.stopped });
    } catch (err) {
      log.error('recovery.hook_failed', '중단 작업 후처리 오류', { err, jobId: job.id });
    }
  }
  clearAllPortSlots(repo);

  // 6. 한도·답변·자원 대기는 그대로 둔다. 해제 예정 시각이 지난 한도 사건만 즉시 해제한다.
  const open = getOpenLimitEvent(repo);
  if (open && open.resumeAt <= o.clock.now()) {
    clearLimitEvent(repo, open.id);
    report.limitReleased = true;
    for (const job of listJobsByState(repo, 'waiting')) {
      if (job.waitReason !== 'limit') continue;
      try {
        if (hooks.onLimitReleased) hooks.onLimitReleased(job);
        else resumeJob(repo, job.id);
      } catch (err) {
        log.error('recovery.hook_failed', '한도 해제 후처리 오류', { err, jobId: job.id });
      }
    }
  }

  // 7. 정리·반영 결과 처리
  await hooks.afterJobs?.();

  log.info('recovery.done', '기동 복구를 마쳤습니다.', {
    killedGroups: report.killedGroups.length,
    runs: report.interruptedRuns.length,
    commands: report.interruptedCommands.length,
    requeued: report.requeued.length,
    stopped: report.stopped.length,
    limitReleased: report.limitReleased,
  });
  return report;
}

/** SIGTERM → `graceMs`(기본 20초) 대기 → 남은 그룹에 SIGKILL → 사라졌는지 확인한다. */
async function killGroups(
  o: RecoveryOptions,
  groups: number[],
  report: RecoveryReport,
): Promise<void> {
  const { procs, clock } = o;
  const poll = o.pollMs ?? POLL_MS;
  const grace = o.graceMs ?? KILL_GRACE_MS;
  for (const g of groups) procs.killGroup(g, 'SIGTERM');
  const waitGone = async (limitMs: number): Promise<number[]> => {
    let left = groups.filter((g) => procs.groupAlive(g));
    for (let waited = 0; left.length > 0 && waited < limitMs; waited += poll) {
      await clock.sleep(poll);
      left = groups.filter((g) => procs.groupAlive(g));
    }
    return left;
  };
  let left = await waitGone(grace);
  if (left.length > 0) {
    o.log.warn('recovery.sigkill', '잔존 프로세스가 SIGTERM에 응답하지 않아 SIGKILL을 보냅니다.', {
      groups: left,
    });
    for (const g of left) procs.killGroup(g, 'SIGKILL');
    left = await waitGone(CONFIRM_MS);
  }
  if (left.length > 0) {
    // 종료를 확인하지 못했는데 같은 작업을 다시 띄우면 중복 실행(KPI-5)이 된다.
    throw new RecoveryError(`잔존 프로세스 그룹을 종료하지 못했습니다: ${left.join(', ')}`);
  }
  report.killedGroups.push(...groups);
}
