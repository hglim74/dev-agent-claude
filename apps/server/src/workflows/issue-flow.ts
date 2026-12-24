import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { enhancementGuideMaterials } from './enhancement-flow.js';
import {
  aiOutputJsonSchema,
  normalizeImplPlan,
  type AiJobKind,
  type AiOutputEnvelope,
  type Persona,
} from '@devserver/shared';
import {
  collectSpecDiffFacts,
  decisionsAddedSince,
  isApprovalSpecPath,
  judgeSpecApproval,
} from './spec/approval-judge.js';
import { collectSpecTargets, createSpecApprovalRequest } from './spec/approval.js';
import type { GhCli } from '../adapters/git/index.js';
import type { AiAdapter } from '../adapters/ai/claude-adapter.js';
import { buildClaudeEnv } from '../adapters/ai/build-claude-args.js';
import type { Spawner } from '../adapters/process/spawn.js';
import { loadEffectiveSettings, snapshotEffective } from '../config/index.js';
import type { EffectiveSettings } from '../config/merge.js';
import {
  createAiSession,
  createComment,
  enqueueJob,
  finishRun,
  getProject,
  getTicket,
  latestResumableSession,
  listComments,
  listSubtasks,
  markDecisionCommitted,
  startRun,
  touchAiSession,
  updateTicket,
  type JobRow,
  type ProjectRow,
  type RepoDeps,
  type TicketRow,
} from '../db/repos/index.js';
import {
  getActiveJobForTicket,
  getTicketBranch,
  latestSessionByCwd,
  updateTicketBranch,
} from '../db/repos/index.js';
import { checkChangeScope } from '../engine/change-scope.js';
import {
  buildAnswerResumePrompt,
  createQuestion,
  findAnswerContext,
  writeDecisionRecord,
} from '../engine/decision.js';
import {
  buildCommitMessage,
  commitWorktree,
  conflictsResolved,
  createTicketWorktree,
  deleteMergedChildBranch,
  deleteMergedTicketBranch,
  mergeSubIntoParent,
  mergeTicketIntoDefault,
  mergeTicketViaPr,
  parseStatusZ,
  prepareResolveMerge,
  prepareRevert,
  stashLeftoverChanges,
  pushDefaultBranch,
  pushTicketBranch,
  subjectOf,
  type CheckOutcome,
  type GitContext,
} from '../engine/git/index.js';
import { hasOrigin, operationInProgress } from '../engine/git/util.js';
import { assignPersona } from '../engine/persona/index.js';
import { decideNext, type RetryDecision } from '../engine/retry.js';
import { checkKindSpecific, judgeRun, shouldRunVerify, type JudgeResult } from '../engine/judge.js';
import { classifyEnvError } from '../engine/env-errors.js';
import type {
  ExecutorMap,
  JobContext,
  JobExecutor,
  JobResult,
  RunnerHooks,
} from '../engine/job-runner.js';
import type { LimitCoordinator } from '../engine/limit-wait.js';
import { detectLimit } from '../engine/limit-detect.js';
import { readAiOutput } from '../engine/output-contract.js';
import { makeSetupRunner } from '../engine/setup-runner.js';
import { clipFailureSummary } from './failure-text.js';
import type { ModuleLogger } from '../logging/index.js';
import { portRangeOfSlot } from '../queue/test-ports.js';
import {
  assembleFirstPrompt,
  assembleResumePrompt,
  effectiveOnConflict,
  type OnConflict,
} from '../prompts/index.js';
import type { WorkflowEvent } from './events.js';
import { guideDocFacts, guideMaterials } from './new-dev-flow.js';
import { createPlanAndSubtasks, isLegacySubtask, markPlanItemDone } from './subtask.js';
import { Outbox, type TicketCore } from './ticket-core.js';
import type { WorkflowContext } from './types.js';

// 05 5절·04 3절·08 5·7절·09 9.1절: 요청 티켓(issue)의 실행 연결부.
// 분석(analyze) → 구현 계획(impl_plan) → 하위 티켓 생성 → 구현(implement, 하위 티켓별) → 머지(merge) → 브랜치 삭제 → done.
// 상태 머신(`transition`)은 순수 함수이므로 여기서는 작업 결과를 사건으로 바꿔 `TicketCore.applyTransition`에 넘긴다.
// 실행기(`execute`)는 run을 돌리고 판정까지만 하고, 티켓 전이는 작업이 `jobs`에 반영된 직후(`onJobEnded`)에 한다 —
// 그래야 다음 작업 등록(`ensureJob`)이 아직 `running`인 현재 작업과 겹치지 않는다.

type AiKind = Extract<AiJobKind, 'analyze' | 'impl_plan' | 'implement' | 'guide'>;

export interface IssueFlowOptions {
  core: TicketCore;
  ai: AiAdapter;
  gitCtx: GitContext;
  /** `git.mergeMode=pr`의 PR 머지(09 11절)에 쓴다. 없으면 PR 방식 머지는 설정 오류로 실패한다. */
  gh?: GhCli;
  /** `verifyCommand`·`testCommand`·`buildCommand` 실행용 */
  spawner: Spawner;
  dataRoot: string;
  homeDir: string;
  log: ModuleLogger;
  /** 한도 대기 조정기. 큐 감독자가 만든 것을 늦게 읽는다 */
  limits?: () => LimitCoordinator | undefined;
  personaDir?: string;
  /** 명령(verify·test·build)의 시간 상한을 시험에서 줄이기 위한 값(ms) */
  commandTimeoutMs?: number;
}

/** 실행기가 판정을 마친 뒤 `onJobEnded`가 전이로 바꾸는 결과 */
type Outcome =
  | { kind: 'analyze'; runId: string; data: AnalyzeData; summary: string }
  | { kind: 'impl_plan'; runId: string; data: unknown; summary: string }
  | {
      kind: 'implement';
      runId: string;
      summary: string;
      commitSha: string | null;
      /** run 전 HEAD — 새 하위 티켓의 spec 승인 범위(`headBefore..commitSha`)에 쓴다 */
      headBefore: string | null;
    }
  | {
      kind: 'guide';
      runId: string;
      summary: string;
      update: 'updated' | 'not_needed';
      reason: string;
    }
  | { kind: 'children_check' }
  | { kind: 'merge'; mergeSha: string; pushFailed: string | null; noChanges: boolean }
  | { kind: 'merge_pr_pending'; since: number; retryAfterSeconds: number; prNumber: number }
  | { kind: 'merge_sub'; mergeSha: string; resumed: boolean; pushWarning: string | null }
  | {
      kind: 'merge_sub_resolve';
      reason: 'conflict' | 'verify_failed';
      files: string[];
      logTail: string;
      actualFiles: string[];
      earlierKeys: string[];
    };

/** 해결 run을 부탁하는 `implement` 작업의 payload(09 5.3절) */
interface ResolvePayload {
  resolve: {
    reason: 'conflict' | 'verify_failed';
    files: string[];
    logTail: string;
    parentKey: string;
    earlierKeys: string[];
  };
}

function parsePrWait(job: JobRow): { since: number } | null {
  if (!job.payloadJson) return null;
  try {
    const v = (JSON.parse(job.payloadJson) as { prWait?: { since?: unknown } }).prWait;
    return v && typeof v.since === 'number' ? { since: v.since } : null;
  } catch {
    return null;
  }
}

function parseResolvePayload(job: JobRow): ResolvePayload['resolve'] | null {
  if (!job.payloadJson) return null;
  try {
    const v = (JSON.parse(job.payloadJson) as Partial<ResolvePayload>).resolve;
    return v && typeof v === 'object' ? v : null;
  } catch {
    return null;
  }
}

interface AnalyzeData {
  causeSummary: string;
  impactScope: string;
  specVerdict: 'change_needed' | 'no_change' | 'no_action';
  verdictReason: string;
}

const READ_ONLY_KINDS: readonly AiKind[] = ['analyze', 'impl_plan'];
const TAIL_MAX = 16_000;

function tail(s: string): string {
  return s.length > TAIL_MAX ? s.slice(s.length - TAIL_MAX) : s;
}

function tailLines(s: string, n: number): string {
  const lines = s.split('\n');
  return lines.length > n ? lines.slice(lines.length - n).join('\n') : s;
}

function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

export class IssueFlow {
  private readonly core: TicketCore;
  private readonly repo: RepoDeps;
  private readonly pending = new Map<string, Outcome>();
  private readonly wtInflight = new Map<
    string,
    Promise<{ ok: true; path: string } | { ok: false; message: string }>
  >();
  private readonly tasks = new Set<Promise<void>>();

  constructor(private readonly o: IssueFlowOptions) {
    this.core = o.core;
    this.repo = o.core.repo;
  }

  /** 이 흐름이 맡는 작업 종류별 실행기 */
  executors(): ExecutorMap {
    const ai = (kind: AiKind): JobExecutor => ({ execute: (ctx) => this.runAi(ctx, kind) });
    return {
      analyze: ai('analyze'),
      impl_plan: ai('impl_plan'),
      implement: { execute: (ctx) => this.runImplement(ctx) },
      guide: ai('guide'),
      merge: { execute: (ctx) => this.runMerge(ctx) },
      merge_sub: { execute: (ctx) => this.runMergeSub(ctx) },
    };
  }

  /** 작업 결과를 티켓 전이로 잇는 훅. `RunnerHooks.onJobEnded`에 합친다. */
  hooks(): Pick<RunnerHooks, 'onJobEnded'> {
    return {
      onJobEnded: (job, result) => {
        const p = this.handleEnded(job, result)
          .catch((err: unknown) =>
            this.o.log.error('flow.ended_failed', '작업 결과를 티켓에 반영하지 못했습니다.', {
              err,
              jobId: job.id,
              ticketId: job.ticketId,
            }),
          )
          .finally(() => this.tasks.delete(p));
        this.tasks.add(p);
      },
    };
  }

  /** 진행 중인 후처리(전이·브랜치 삭제)가 모두 끝날 때까지 기다린다(시험·종료용). */
  async idle(): Promise<void> {
    while (this.tasks.size > 0) await Promise.all([...this.tasks]);
  }

  // ───────── 공통 ─────────

  private settings(project: ProjectRow, ticket: TicketRow): EffectiveSettings {
    return loadEffectiveSettings(
      this.repo,
      { dataRoot: this.o.dataRoot, homeDir: this.o.homeDir },
      { projectId: project.id, ticketId: ticket.id },
    );
  }

  /** 트랜잭션 하나로 사건을 적용한다. 전이가 거부되면 로그만 남기고 null. */
  private apply(
    ticketId: string,
    event: WorkflowEvent,
    extra: (r: RepoDeps, row: TicketRow) => WorkflowContext = () => ({}),
    after?: (r: RepoDeps, row: TicketRow) => void,
  ): TicketRow | null {
    const outbox = new Outbox();
    try {
      const row = this.core.tx((r) => {
        const cur = getTicket(r, ticketId);
        if (!cur) return null;
        const ctx = { ...this.core.buildContext(r, cur), ...extra(r, cur) };
        const res = this.core.applyTransition(r, cur, event, ctx, { userId: null, outbox });
        after?.(r, res.row);
        return res.row;
      });
      this.core.flush(outbox);
      return row;
    } catch (err) {
      this.o.log.warn('flow.transition_rejected', '티켓 전이를 적용하지 못했습니다.', {
        err,
        ticketId,
        event: event.type,
      });
      return null;
    }
  }

  private comment(
    ticketId: string,
    body: string,
    kind: 'note' | 'progress' | 'error' = 'note',
  ): void {
    createComment(this.repo, { ticketId, author: 'ai', kind, body, source: 'server' });
  }

  /**
   * 19 핵심 결정 7: 새 하위 티켓의 implement가 메인 worktree에서 시작하기 전, 마지막 run이 다른 티켓이고
   * 미커밋 변경이 남아 있으면 `git stash push -u`로 보관하고 메인·이전 티켓에 note를 남긴다.
   * 같은 티켓의 재시도는 변경을 그대로 둔다. 보관에 실패하면 run을 시작하지 않는다.
   */
  private async stashLeftoverForSubtask(
    ticket: TicketRow,
    kind: AiKind,
    cwd: string,
  ): Promise<JobResult | null> {
    if (kind !== 'implement' || ticket.type !== 'subtask' || !ticket.parentId) return null;
    if (isLegacySubtask(this.repo, ticket)) return null;
    const last = latestSessionByCwd(this.repo, cwd);
    if (!last || last.ticketId === ticket.id) return null;
    const prev = getTicket(this.repo, last.ticketId);
    if (!prev) return null;
    const res = await stashLeftoverChanges(this.o.gitCtx, {
      worktreePath: cwd,
      previousKey: prev.key,
    });
    if (!res.ok) {
      this.comment(ticket.id, res.message, 'error');
      return this.fail(res.message);
    }
    if (!res.stashed) return null;
    const shown = res.files.slice(0, 10).join(', ') + (res.files.length > 10 ? ' 외' : '');
    const body = `${prev.key}가 남긴 미커밋 변경 ${res.files.length}개를 \`git stash\`(devserver: ${prev.key} 잔여 변경)로 보관하고 ${ticket.key}을(를) 깨끗한 작업 폴더에서 시작한다. 변경 파일: ${shown}`;
    this.comment(ticket.id, body);
    if (prev.id !== ticket.parentId) this.comment(prev.id, body);
    this.comment(ticket.parentId, body);
    return null;
  }

  /** 되돌리기 티켓의 첫 하위 항목(`planOrder` 최소)인가 */
  private isFirstSubtask(sub: TicketRow, parent: TicketRow): boolean {
    const orders = listSubtasks(this.repo, parent.id)
      .filter((c) => c.status !== 'canceled' && c.planOrder !== null)
      .map((c) => c.planOrder as number);
    return orders.length > 0 && sub.planOrder === Math.min(...orders);
  }

  private fail(summary: string, retriesLeft = false): JobResult {
    return { status: 'failed', retriesLeft, summary };
  }

  /**
   * 같은 티켓의 worktree 준비는 한 번에 하나만 한다. 병렬 하위 티켓이 동시에 상위 worktree를 만들려 해도
   * 먼저 시작한 준비를 함께 기다려 "브랜치가 이미 있음"으로 실패하지 않는다(19 4.1절).
   */
  private ensureWorktree(
    ctx: JobContext | null,
    ticket: TicketRow,
    project: ProjectRow,
    eff: EffectiveSettings,
  ): Promise<{ ok: true; path: string } | { ok: false; message: string }> {
    const running = this.wtInflight.get(ticket.id);
    if (running) return running;
    const p = this.ensureWorktreeOnce(ctx, ticket, project, eff).finally(() =>
      this.wtInflight.delete(ticket.id),
    );
    this.wtInflight.set(ticket.id, p);
    return p;
  }

  private async ensureWorktreeOnce(
    ctx: JobContext | null,
    ticket: TicketRow,
    project: ProjectRow,
    eff: EffectiveSettings,
  ): Promise<{ ok: true; path: string } | { ok: false; message: string }> {
    const parent = ticket.parentId ? getTicket(this.repo, ticket.parentId) : undefined;
    // 19 3절: 새 하위 티켓은 자기 브랜치·worktree 없이 메인 티켓의 worktree를 그대로 쓴다.
    if (parent && ticket.type === 'subtask' && !isLegacySubtask(this.repo, ticket)) {
      return this.ensureWorktree(ctx, parent, project, eff);
    }
    if (parent) {
      const pr = await this.ensureWorktree(ctx, parent, project, eff);
      if (!pr.ok) return pr;
    }
    const res = await createTicketWorktree(this.o.gitCtx, {
      projectId: project.id,
      projectDir: project.folderPath,
      slug: project.slug,
      worktreeRoot: String(eff.values['worktreeRoot']),
      ticketKey: ticket.key,
      ticketId: ticket.id,
      defaultBranch: String(eff.values['git.defaultBranch'] ?? 'main'),
      ...(parent ? { parentKey: parent.key } : {}),
      copyFiles: (eff.values['worktreeCopyFiles'] as string[] | undefined) ?? [],
      runSetup: makeSetupRunner({
        spawner: this.o.spawner,
        command: eff.values['setupCommand'],
        timeoutMs: this.timeoutMs(eff),
        env: buildClaudeEnv({ base: process.env, claudeEnv: {}, portSlot: ctx?.portSlot ?? null }),
        ctx,
      }),
    });
    return res.ok ? { ok: true, path: res.worktreePath } : { ok: false, message: res.message };
  }

  private async changedFiles(cwd: string): Promise<string[]> {
    const r = await this.o.gitCtx.git.run(cwd, [
      'status',
      '--porcelain',
      '-z',
      '--untracked-files=all',
    ]);
    return [...new Set(parseStatusZ(r.stdout).map((e) => e.path))];
  }

  private async revert(cwd: string, rels: readonly string[]): Promise<void> {
    for (const rel of rels) {
      const tracked = await this.o.gitCtx.git.run(cwd, ['ls-files', '--error-unmatch', '--', rel], {
        allowFailure: true,
      });
      if (tracked.code === 0) {
        await this.o.gitCtx.git.run(cwd, ['checkout', 'HEAD', '--', rel], { allowFailure: true });
      } else {
        fs.rmSync(path.join(cwd, rel), { recursive: true, force: true });
      }
    }
  }

  /** 셸 명령 하나를 실행한다(검증·시험·빌드). 종료 코드와 출력 끝부분을 돌려준다. */
  private async runCommand(
    ctx: JobContext | null,
    cwd: string,
    command: string,
    timeoutMs: number,
  ): Promise<{ code: number | null; tail: string; timedOut: boolean }> {
    let out = '';
    const env = buildClaudeEnv({
      base: process.env,
      claudeEnv: {},
      portSlot: ctx?.portSlot ?? null,
    });
    const proc = await this.o.spawner.spawn({
      command: 'bash',
      args: ['-c', command],
      cwd,
      env,
      stdin: '',
      onStdout: (c) => (out = tail(out + c)),
      onStderr: (c) => (out = tail(out + c)),
    });
    const handle = {
      pid: proc.pid,
      pgid: proc.pgid,
      startTicks: proc.startTicks,
      kill: (s: 'SIGTERM' | 'SIGKILL') => void proc.kill(s),
    };
    ctx?.registerProcess(handle);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      proc.kill('SIGKILL');
    }, timeoutMs);
    const onAbort = (): void => void proc.kill('SIGTERM');
    ctx?.signal.addEventListener('abort', onAbort, { once: true });
    try {
      const exit = await proc.exited;
      return { code: exit.code, tail: out, timedOut };
    } finally {
      clearTimeout(timer);
      ctx?.signal.removeEventListener('abort', onAbort);
      ctx?.unregisterProcess(handle);
    }
  }

  private timeoutMs(eff: EffectiveSettings): number {
    return (
      this.o.commandTimeoutMs ??
      Math.max(1, Number(eff.values['commandTimeoutMinutes'] ?? 30)) * 60_000
    );
  }

  // ───────── AI run(analyze · impl_plan · implement) ─────────

  private materials(kind: AiKind, ticket: TicketRow, project: ProjectRow): string {
    if (kind === 'guide') {
      return ticket.type === 'enhancement'
        ? enhancementGuideMaterials(this.repo, ticket)
        : guideMaterials(this.repo, ticket);
    }
    const parts: string[] = [`작업 유형: ${kind}`];
    parts.push(`티켓: ${ticket.key} (${ticket.type}) ${ticket.title}`);
    if (ticket.description.trim()) parts.push(`설명:\n${ticket.description}`);
    const comments = listComments(this.repo, ticket.id);
    const notes = comments.filter((c) => c.author === 'admin' && c.kind === 'note');
    if (notes.length > 0) {
      parts.push(`관리자 코멘트:\n${notes.map((c) => `- ${c.body}`).join('\n')}`);
    }
    if (kind === 'impl_plan') {
      const analysis = [...comments].reverse().find((c) => c.author === 'ai' && c.kind === 'note');
      if (analysis) parts.push(`분석 결과:\n${analysis.body}`);
      parts.push(
        'items의 각 항목은 하위 티켓 하나가 된다. 항목 하나가 한 번의 구현 작업으로 끝낼 수 있는 크기여야 한다.',
      );
    }
    if (kind === 'implement') {
      const parent = ticket.parentId ? getTicket(this.repo, ticket.parentId) : undefined;
      if (parent) {
        parts.push(`상위 티켓: ${parent.key} ${parent.title}`);
        const analysis = [...listComments(this.repo, parent.id)]
          .reverse()
          .find((c) => c.author === 'ai' && c.kind === 'note');
        if (analysis) parts.push(`상위 티켓 분석:\n${analysis.body}`);
      }
      if (parent) {
        const siblings = listSubtasks(this.repo, parent.id);
        const order = ticket.planOrder ?? Number.MAX_SAFE_INTEGER;
        const doneList = siblings.filter((s) => s.id !== ticket.id && s.status === 'done');
        const rest = siblings.filter(
          (s) =>
            s.id !== ticket.id &&
            s.status !== 'done' &&
            s.status !== 'canceled' &&
            (s.planOrder ?? Number.MAX_SAFE_INTEGER) > order,
        );
        parts.push(
          `작업 브랜치: ticket/${parent.key}(메인 티켓 브랜치). 앞 단계 하위 티켓의 commit이 이미 포함되어 있다. 이번 항목 범위만 구현한다.`,
        );
        parts.push(
          `완료된 앞 단계:\n${doneList.length > 0 ? doneList.map((s) => `- ${s.key} ${s.title}`).join('\n') : '(없음)'}`,
        );
        if (rest.length > 0) {
          parts.push(
            `남은 뒤 단계(구현하지 않는다):\n${rest.map((s) => `- ${s.key} ${s.title}`).join('\n')}`,
          );
        }
      }
      parts.push(`프로젝트 스택: ${project.stack}`);
    }
    return parts.join('\n\n');
  }

  /**
   * `implement` 작업. 하위 티켓은 AI 구현 run이다. 상위 티켓의 `implement` 작업은 구현 중 spec 변경 승인(T-*-12)에서
   * `implementing`으로 돌아올 때 등록되는 "이어가기" 작업이라 AI를 부르지 않고 하위 완료 여부만 다시 확인한다.
   */
  private async runImplement(ctx: JobContext): Promise<JobResult> {
    const ticket = getTicket(this.repo, ctx.job.ticketId);
    if (ticket && ticket.type !== 'subtask' && ticket.status === 'implementing') {
      this.pending.set(ctx.job.id, { kind: 'children_check' });
      return { status: 'succeeded' };
    }
    return this.runAi(ctx, 'implement');
  }

  private readonly subImpacts = new Map<string, unknown[]>();
  private rememberSubImpact(ticketId: string, impact: unknown): void {
    const a = this.subImpacts.get(ticketId) ?? [];
    a.push(impact);
    this.subImpacts.set(ticketId, a);
  }

  private async runAi(ctx: JobContext, kind: AiKind): Promise<JobResult> {
    const { repo } = this;
    const job = ctx.job;
    const ticket = getTicket(repo, job.ticketId);
    const project = ticket ? getProject(repo, ticket.projectId) : undefined;
    if (!ticket || !project) return this.fail('티켓 또는 프로젝트를 찾을 수 없음');

    // T-ISS-01·T-SUB-01: 작업이 배정되면 `open`에서 첫 단계로 넘어간다(스케줄러가 선행·착수 조건을 이미 확인했다).
    if (ticket.status === 'open') {
      const moved = this.apply(ticket.id, { type: 'assign' }, () => ({
        dependenciesDone: true,
        subtaskStartable: true,
      }));
      if (!moved) return this.fail('작업 배정 전이가 거부됨');
    }

    const eff = this.settings(project, ticket);
    const readOnly = READ_ONLY_KINDS.includes(kind);
    let cwd = project.folderPath;
    if (!readOnly) {
      const wt = await this.ensureWorktree(ctx, ticket, project, eff);
      if (!wt.ok) return this.fail(`worktree 준비 실패: ${wt.message}`);
      cwd = wt.path;
      const stashFail = await this.stashLeftoverForSubtask(ticket, kind, cwd);
      if (stashFail) return stashFail;
    }

    // 09 5.3절: 하위 티켓의 해결 run — 상위 브랜치를 `--no-commit`으로 가져온 상태를 서버가 먼저 만든다.
    let resolveMode = false;
    let resolveInfo = '';
    if (
      kind === 'implement' &&
      ticket.type === 'subtask' &&
      ticket.parentId &&
      isLegacySubtask(repo, ticket)
    ) {
      const payload = parseResolvePayload(job);
      const inMerge =
        (await operationInProgress(this.o.gitCtx.git, cwd, fs.existsSync)) === 'MERGE_HEAD';
      const parent = getTicket(repo, ticket.parentId);
      if ((payload || inMerge) && parent) {
        const prep = await prepareResolveMerge(this.o.gitCtx, {
          worktreePath: cwd,
          targetKey: parent.key,
        });
        if (!prep.ok) return this.fail(prep.message);
        resolveMode = true;
        const files = prep.conflictFiles.length > 0 ? prep.conflictFiles : (payload?.files ?? []);
        resolveInfo = [
          `머지 해결 작업: 상위 브랜치 ticket/${parent.key}를 이 작업 폴더에 머지한 상태다.`,
          payload?.reason === 'verify_failed'
            ? '충돌은 없었지만 합친 결과의 verifyCommand가 실패했다. 아래 로그를 보고 고친다.'
            : `충돌 파일: ${files.length > 0 ? files.join(', ') : '(없음)'}. 충돌 표시(<<<<<<<, =======, >>>>>>>)를 모두 없애고 양쪽의 변경 의도를 함께 살린다.`,
          payload?.earlierKeys.length ? `먼저 머지한 티켓: ${payload.earlierKeys.join(', ')}` : '',
          payload?.logTail ? `실패 로그 끝부분:\n${payload.logTail}` : '',
          '`.git`에는 쓸 수 없다. commit은 서버가 만든다.',
        ]
          .filter((l) => l !== '')
          .join('\n');
      }
    }

    // 09 8절: 되돌리기 티켓의 첫 하위 항목은 run 직전에 서버가 `git revert --no-commit -m 1 M`을 적용해 둔다.
    let revertMode = false;
    let revertSha = '';
    if (kind === 'implement' && ticket.type === 'subtask' && ticket.parentId && !resolveMode) {
      const parent = getTicket(repo, ticket.parentId);
      if (parent?.revertOfSha && this.isFirstSubtask(ticket, parent)) {
        const prep = await prepareRevert(this.o.gitCtx, {
          worktreePath: cwd,
          mergeSha: parent.revertOfSha,
        });
        if (!prep.ok) return this.fail(prep.message);
        revertMode = true;
        revertSha = parent.revertOfSha;
        resolveInfo = [
          `되돌리기 작업: 머지 commit ${revertSha.slice(0, 12)}의 변경을 이 작업 폴더에 \`git revert --no-commit -m 1\`로 적용해 둔 상태다.`,
          prep.conflictFiles.length > 0
            ? `충돌 파일: ${prep.conflictFiles.join(', ')}. 충돌 표시(<<<<<<<, =======, >>>>>>>)를 모두 없애고 되돌리는 의도를 살린다.`
            : '충돌은 없다. 되돌린 결과가 시험·빌드에 맞는지 확인하고 필요한 후속 수정만 한다.',
          '`decisions.md`의 결정 기록은 지우지 않는다. `.git`에는 쓸 수 없고 commit은 서버가 만든다.',
        ].join('\n');
      }
    }

    const persona = (job.persona ?? 'impl_general') as Persona;
    const configured = String(eff.values['onConflict'] ?? 'ask') as OnConflict;
    const onConflict = effectiveOnConflict(kind, configured, ticket.origin === 'system');
    const ports = portRangeOfSlot(job.portSlot ?? 0);
    const maxRetries = Number(eff.values['maxRetries'] ?? 2);
    const verifyCommand = String(eff.values['verifyCommand'] ?? '').trim();
    const decisionsPath = fs.existsSync(path.join(cwd, 'decisions.md'))
      ? path.join(cwd, 'decisions.md')
      : null;

    // 답변 후 이어하기(10.1절): 같은 세션에 답변을 전한다.
    const answer = findAnswerContext(repo, ticket.id);
    const prior = answer?.needsRecord
      ? latestResumableSession(repo, ticket.id, persona)
      : undefined;
    const sessionId = prior?.id ?? randomUUID();
    let resume = prior !== undefined;
    if (!prior) {
      createAiSession(repo, {
        id: sessionId,
        projectId: project.id,
        ticketId: ticket.id,
        cwd,
        persona,
      });
    }
    let prompt =
      resume && answer
        ? buildAnswerResumePrompt(answer, ports)
        : assembleFirstPrompt({
            kind,
            projectName: project.name,
            ticketKey: ticket.key,
            cwd,
            writeScope: readOnly ? '없음(파일을 바꾸지 않는다)' : '작업 폴더 안의 소스·시험·문서',
            portBase: ports.portBase,
            portEnd: ports.portEnd,
            persona,
            projectPersonaInstruction: str(eff.values[`personas.${persona}.instructions`]) || null,
            onConflict,
            selfIncident: ticket.origin === 'system',
            decisionsPath,
            verifyCommand,
            inputMaterials:
              this.materials(kind, ticket, project) + (resolveInfo ? `\n\n${resolveInfo}` : ''),
            ...(this.o.personaDir ? { personaDir: this.o.personaDir } : {}),
          });
    if (answer && resume && !readOnly) {
      // 답변은 작업 폴더의 decisions.md에 남기고 이번 commit에 함께 담는다.
      await writeDecisionRecord(cwd, {
        date: new Date(repo.clock.now()).toISOString().slice(0, 10),
        ticketKey: ticket.key,
        summary: answer.request.summary,
        answer: answer.answerLabel,
      });
    }

    const model =
      (readOnly ? (eff.values['planModel'] as string | null) : null) ??
      (eff.values['model'] as string | null) ??
      null;
    const maxTurns = Number(eff.values[readOnly ? 'maxTurns.plan' : 'maxTurns.step'] ?? 25);
    let formatRetried = false;
    let judged: JudgeResult | null = null;
    let lastRunId = '';
    let outcome: Outcome | null = null;
    let outcomeHeadBefore: string | null = null;
    let failureReason = '';

    for (let round = 0; round < 2; round++) {
      const logDir = path.join(this.o.dataRoot, 'logs', 'runs', repo.ids.next());
      const headBefore = readOnly
        ? null
        : (
            await this.o.gitCtx.git.run(cwd, ['rev-parse', 'HEAD'], { allowFailure: true })
          ).stdout.trim() || null;
      const run = startRun(repo, {
        jobId: job.id,
        projectId: project.id,
        ticketId: ticket.id,
        sessionId,
        persona,
        config: JSON.parse(snapshotEffective(eff)) as unknown,
        input: { kind, onConflict, maxRetries },
        logDir,
        model,
        headBefore,
      });
      outcomeHeadBefore = headBefore;
      lastRunId = run.id;
      const res = await this.o.ai.run({
        runId: run.id,
        logDir,
        cwd,
        prompt,
        sessionId,
        resume,
        jsonSchema: aiOutputJsonSchema(),
        maxTurns,
        permissionStrategy: eff.values['permissionStrategy'] as 'bypass',
        allowedTools: (eff.values['allowedTools'] as string[] | undefined) ?? [],
        model,
        fallbackModel: (eff.values['fallbackModel'] as string | null) ?? null,
        maxBudgetUsd: (eff.values['maxBudgetUsd'] as number | null) ?? null,
        readOnly,
        portSlot: job.portSlot,
        signal: ctx.signal,
        onSpawned: (proc) =>
          ctx.registerProcess({
            pid: proc.pid,
            pgid: proc.pgid,
            startTicks: proc.startTicks,
            runId: run.id,
            kill: (s) => void proc.kill(s),
          }),
      });
      const s = res.summary;
      const abortKind = ctx.abortKind();
      const limit = detectLimit({
        endedInError: res.exitCode !== 0 || s.isError,
        errorResultText: s.isError ? s.resultText : null,
        stderr: res.stderrTail,
        structuredHint: s.limitHint,
      });

      // 변경 범위 검사(7.1절 7번): 허용 밖 변경은 되돌린다.
      let outOfScope: string[] = [];
      let changed: string[] = [];
      if (res.outcome !== 'aborted') {
        changed = await this.changedFiles(cwd);
        const scope = checkChangeScope({
          jobKind: kind,
          files: changed.map((p) => ({ path: p })),
        });
        outOfScope = [...new Set(scope.violations.map((v) => v.path).filter(Boolean))];
        if (outOfScope.length > 0) {
          await this.revert(cwd, outOfScope);
          changed = changed.filter((c) => !outOfScope.includes(c));
        }
      }

      const output =
        s.sawResult && !s.isError
          ? readAiOutput(kind, s, {
              ticketType: ticket.type,
              // 08 6.2절: 구현 run이 spec/을 바꿨으면 specImpact(APC-4·5)가 필요하다.
              specChanged: changed.some(isApprovalSpecPath),
            })
          : null;
      const data = output?.ok
        ? (output.value.data as Record<string, unknown> | undefined)
        : undefined;
      if (kind === 'implement' && output?.ok && changed.some(isApprovalSpecPath)) {
        this.rememberSubImpact(ticket.id, data?.['specImpact']);
      }
      const noChangeReason = str(data?.['noChangeReason']);
      const guideUpdate = data?.['guideUpdate'] === 'not_needed' ? 'not_needed' : 'updated';
      const kindCheck = checkKindSpecific({
        kind,
        ticketType: ticket.type,
        hasChanges: changed.length > 0 || resolveMode || revertMode,
        noChangeReason,
        ...(kind === 'guide' ? { guideUpdate, ...guideDocFacts(cwd) } : {}),
      });

      // 검증 명령(7.2절): implement는 항상, 변경이 없으면 건너뛴다(변경 없음 사유 인정 시).
      let verify: { ran: boolean; exitCode: number | null; tail?: string } = {
        ran: false,
        exitCode: null,
      };
      let verifyTail = '';
      if (
        output?.ok &&
        verifyCommand !== '' &&
        res.outcome === 'exited' &&
        !abortKind &&
        outOfScope.length === 0 &&
        kindCheck.ok &&
        shouldRunVerify(kind, changed) &&
        (changed.length > 0 || kind !== 'implement')
      ) {
        const v = await this.runCommand(ctx, cwd, verifyCommand, this.timeoutMs(eff));
        verify = { ran: true, exitCode: v.timedOut ? null : v.code, tail: v.tail };
        verifyTail = v.tail;
      }

      // commit(구현·가이드): 서버가 한다(INH-03).
      let commit: { ok: boolean; message?: string } = { ok: true };
      let commitSha: string | null = null;
      const willCommit =
        (kind === 'implement' || (kind === 'guide' && changed.length > 0)) &&
        output?.ok === true &&
        output.value.outcome === 'completed' &&
        outOfScope.length === 0 &&
        kindCheck.ok &&
        (!verify.ran || verify.exitCode === 0);
      // 5.3절 4번: 충돌 표시·미해결 경로가 남았으면 commit하지 않고 실패로 판정한다.
      let unresolved: string | null = null;
      if (willCommit && (resolveMode || revertMode)) {
        const chk = await conflictsResolved(this.o.gitCtx, cwd);
        if (!chk.ok) unresolved = chk.message;
      }
      if (willCommit && unresolved) {
        commit = { ok: false, message: unresolved };
      } else if (willCommit) {
        // 새 하위 티켓은 메인 티켓의 브랜치에 commit한다(commit 연결·trailer는 하위 티켓, head_commit은 메인 행).
        const mainTicket =
          ticket.type === 'subtask' && ticket.parentId && !isLegacySubtask(repo, ticket)
            ? getTicket(repo, ticket.parentId)
            : undefined;
        const branch = getTicketBranch(repo, (mainTicket ?? ticket).id);
        const c = await commitWorktree(this.o.gitCtx, {
          projectId: project.id,
          worktreePath: cwd,
          ...(branch ? { expectedBranch: branch.branchName } : {}),
          message: buildCommitMessage({
            kind: resolveMode
              ? 'merge_parent_into_sub'
              : revertMode
                ? 'revert'
                : kind === 'guide'
                  ? 'guide'
                  : 'implement_feat',
            ...(revertMode ? { reverts: revertSha } : {}),
            summary: kind === 'guide' ? `${ticket.title} 설치·사용 가이드` : ticket.title,
            ticketKey: ticket.key,
            runId: run.id,
          }),
          allowEmpty: kind === 'implement' && (changed.length === 0 || resolveMode),
          ticketId: ticket.id,
          runId: run.id,
          origin: 'server',
        });
        commit = c.ok ? { ok: true } : { ok: false, message: c.message };
        commitSha = c.ok ? c.sha : null;
        if (c.ok && mainTicket) updateTicketBranch(repo, mainTicket.id, { headCommit: c.sha });
      }

      judged = judgeRun({
        abortKind,
        limitReached: limit.reached,
        // 08 7.4절: 인증 실패 등 실행 환경 오류는 티켓 실패가 아니라 `interrupted`(environment)
        envError:
          res.outcome === 'exited'
            ? classifyEnvError({
                exitCode: res.exitCode,
                sawResponseEvent: s.sawResponseEvent,
                stderrTail: res.stderrTail,
                resultText: s.resultText,
                isError: s.isError,
              })
            : null,
        adapterOutcome: res.outcome,
        exitCode: res.exitCode,
        sawResult: s.sawResult,
        isError: s.isError,
        output,
        onConflict,
        outOfScopeFiles: outOfScope,
        kindCheck,
        verify,
        commit,
      });
      failureReason = judged.reason;

      switch (judged.verdict) {
        case 'interrupted':
          finishRun(repo, run.id, {
            status: 'interrupted',
            interruptReason: judged.interruptReason ?? 'server',
            exitCode: res.exitCode,
          });
          if (judged.envError) {
            // 응답 없이 끝난 세션은 이어 쓰지 않는다(환경을 고친 뒤 새 세션으로).
            touchAiSession(repo, sessionId, { resumable: false });
            return { status: 'interrupted', reason: 'environment', detail: judged.reason };
          }
          return {
            status: 'interrupted',
            reason: judged.interruptReason ?? 'server',
          };
        case 'limit_reached': {
          finishRun(repo, run.id, {
            status: 'failed',
            exitCode: res.exitCode,
            failureSummary: '사용량 한도',
          });
          const coordinator = this.o.limits?.();
          if (!coordinator) return { status: 'waiting', reason: 'action' };
          const h = coordinator.handle(job, limit);
          this.apply(ticket.id, { type: 'limit_reached', exhausted: h.exhausted });
          return h.result;
        }
        case 'needs_decision': {
          finishRun(repo, run.id, {
            status: 'succeeded',
            exitCode: res.exitCode,
            turns: s.turns,
            costUsd: s.costUsd,
            result: output?.ok ? output.value : null,
          });
          const decision = output?.ok ? output.value.decision : undefined;
          if (!decision) return this.fail('결정 요청에 선택지가 없음');
          const mode = onConflict === 'pause' ? 'pause' : 'ask';
          let created: ReturnType<typeof createQuestion> | null = null;
          this.apply(
            ticket.id,
            { type: 'question', mode },
            () => ({}),
            (r) => {
              created = createQuestion(r, { job, runId: run.id, decision, mode });
            },
          );
          touchAiSession(repo, sessionId);
          return (
            (created as ReturnType<typeof createQuestion> | null)?.result ??
            this.fail('질문 생성 실패')
          );
        }
        case 'failed': {
          finishRun(repo, run.id, {
            status: 'failed',
            exitCode: res.exitCode,
            verifyExitCode: verify.ran ? verify.exitCode : null,
            turns: s.turns,
            costUsd: s.costUsd,
            failureSummary: judged.reason,
          });
          if (judged.code === 'contract' && !formatRetried && judged.contractErrors) {
            formatRetried = true;
            resume = true;
            prompt = assembleResumePrompt({
              situation: 'format_retry',
              portBase: ports.portBase,
              portEnd: ports.portEnd,
              errors: judged.contractErrors,
            });
            continue;
          }
          const next: RetryDecision = decideNext(judged, {
            retryCount: job.retryCount,
            maxRetries,
          });
          touchAiSession(repo, sessionId, { resumable: false });
          return this.fail(
            `${judged.reason}${verifyTail ? `\n${verifyTail}` : ''}`,
            next.action === 'retry',
          );
        }
        case 'succeeded': {
          finishRun(repo, run.id, {
            status: 'succeeded',
            exitCode: res.exitCode,
            verifyExitCode: verify.ran ? verify.exitCode : null,
            turns: s.turns,
            costUsd: s.costUsd,
            headAfter: commitSha,
            result: output?.ok ? output.value : null,
          });
          touchAiSession(repo, sessionId);
          if (answer?.needsRecord) {
            markDecisionCommitted(repo, answer.request.id, commitSha ?? 'none');
          }
          const env = (output as { ok: true; value: AiOutputEnvelope & { data?: unknown } }).value;
          outcome =
            kind === 'analyze'
              ? { kind, runId: run.id, data: env.data as AnalyzeData, summary: env.summary }
              : kind === 'impl_plan'
                ? { kind, runId: run.id, data: env.data, summary: env.summary }
                : kind === 'guide'
                  ? {
                      kind,
                      runId: run.id,
                      summary: env.summary,
                      update: guideUpdate,
                      reason: str(data?.['reason']),
                    }
                  : {
                      kind,
                      runId: run.id,
                      summary: env.summary,
                      commitSha,
                      headBefore: outcomeHeadBefore,
                    };
          break;
        }
      }
      break;
    }
    if (!outcome) return this.fail(`${failureReason || '판정되지 않음'} (run ${lastRunId})`);
    this.pending.set(job.id, outcome);
    return { status: 'succeeded' };
  }

  // ───────── 머지 ─────────

  private async runMerge(ctx: JobContext): Promise<JobResult> {
    const { repo } = this;
    const job = ctx.job;
    const ticket = getTicket(repo, job.ticketId);
    const project = ticket ? getProject(repo, ticket.projectId) : undefined;
    if (!ticket || !project) return this.fail('티켓 또는 프로젝트를 찾을 수 없음');
    const eff = this.settings(project, ticket);
    const wt = await this.ensureWorktree(ctx, ticket, project, eff);
    if (!wt.ok) return this.fail(`worktree 준비 실패: ${wt.message}`);
    const git = this.o.gitCtx.git;
    const defaultBranch = String(eff.values['git.defaultBranch'] ?? 'main');
    const remote = await hasOrigin(git, project.folderPath);
    const testCommand = String(eff.values['testCommand'] ?? '').trim();
    const buildCommand = String(eff.values['buildCommand'] ?? '').trim();
    const commands = [testCommand, buildCommand].filter((c) => c !== '');
    const timeout = this.timeoutMs(eff);

    if (eff.values['git.mergeMode'] === 'pr') {
      return this.runMergePr(ctx, {
        ticket,
        project,
        wtPath: wt.path,
        defaultBranch,
        commands,
        timeout,
      });
    }

    const res = await mergeTicketIntoDefault(this.o.gitCtx, {
      projectId: project.id,
      projectDir: project.folderPath,
      worktreePath: wt.path,
      ticketKey: ticket.key,
      ticketId: ticket.id,
      defaultBranch,
      remote,
      message: buildCommitMessage({
        kind: 'merge_default',
        summary: ticket.title,
        ticketKey: ticket.key,
      }),
      isServerCommit: () => true,
      lastSyncedSha: project.lastSyncedCommit,
      ...(commands.length > 0
        ? {
            runChecks: async (dir: string): Promise<CheckOutcome> => {
              for (const c of commands) {
                const r = await this.runCommand(ctx, dir, c, timeout);
                if (r.code !== 0) return { ok: false, logTail: r.tail };
              }
              return { ok: true };
            },
          }
        : {}),
    });
    if (ctx.abortKind()) {
      return { status: 'interrupted', reason: ctx.abortKind() === 'cancel' ? 'cancel' : 'stop' };
    }
    if (!res.ok) {
      return this.fail(
        `머지 실패(${res.reason}): ${res.message}${res.logTail ? `\n${res.logTail}` : ''}${
          res.files ? `\n파일: ${res.files.join(', ')}` : ''
        }`,
      );
    }
    let pushFailed: string | null = null;
    const push = await pushDefaultBranch(this.o.gitCtx, {
      cwd: project.folderPath,
      defaultBranch,
      remote,
      mergeSha: res.mergeSha,
      ticketId: ticket.id,
    });
    if (!push.ok) pushFailed = push.message;
    this.pending.set(job.id, {
      kind: 'merge',
      mergeSha: res.mergeSha,
      pushFailed,
      noChanges: res.noChanges,
    });
    return { status: 'succeeded' };
  }

  /** 09 11절: PR 방식 머지. 검사 대기는 작업을 끝내고 60초 뒤의 새 `merge` 작업으로 이어 슬롯을 반납한다. */
  private async runMergePr(
    ctx: JobContext,
    a: {
      ticket: TicketRow;
      project: ProjectRow;
      wtPath: string;
      defaultBranch: string;
      commands: string[];
      timeout: number;
    },
  ): Promise<JobResult> {
    const { repo } = this;
    const { ticket, project } = a;
    const gh = this.o.gh;
    if (!gh) return this.fail('PR 방식 머지에 필요한 gh 실행기가 설정되지 않았습니다.');
    if (!(await hasOrigin(this.o.gitCtx.git, project.folderPath))) {
      return this.fail('git.mergeMode=pr에는 GitHub 원격(origin)이 필요합니다.');
    }
    const message = buildCommitMessage({
      kind: 'merge_default',
      summary: ticket.title,
      ticketKey: ticket.key,
    });
    const children = listSubtasks(repo, ticket.id);
    const verified =
      a.commands.length > 0
        ? `시험·빌드 명령 통과: ${a.commands.join(', ')}`
        : '시험(빌드) 명령 없음';
    const body = [
      `티켓: ${ticket.key} ${ticket.title}`,
      '',
      children.length > 0 ? '하위 티켓:' : '하위 티켓: 없음',
      ...children.map((c) => `- ${c.key} ${c.title} (${c.status})`),
      '',
      `검증 결과: ${verified}`,
    ].join('\n');
    const prior = parsePrWait(ctx.job);
    const now = repo.clock.now();
    const res = await mergeTicketViaPr(this.o.gitCtx, {
      projectId: project.id,
      projectDir: project.folderPath,
      worktreePath: a.wtPath,
      ticketKey: ticket.key,
      ticketId: ticket.id,
      defaultBranch: a.defaultBranch,
      gh,
      title: subjectOf(message),
      body,
      mergeBody: message.split('\n').slice(1).join('\n').trim() + '\n',
      prNumber: getTicketBranch(repo, ticket.id)?.prNumber ?? null,
      waitedMs: prior ? now - prior.since : 0,
      ...(a.commands.length > 0
        ? {
            runChecks: async (dir: string): Promise<CheckOutcome> => {
              for (const c of a.commands) {
                const r = await this.runCommand(ctx, dir, c, a.timeout);
                if (r.code !== 0) return { ok: false, logTail: r.tail };
              }
              return { ok: true };
            },
          }
        : {}),
    });
    if (ctx.abortKind()) {
      return { status: 'interrupted', reason: ctx.abortKind() === 'cancel' ? 'cancel' : 'stop' };
    }
    if (res.status === 'pending') {
      this.pending.set(ctx.job.id, {
        kind: 'merge_pr_pending',
        since: prior?.since ?? now,
        retryAfterSeconds: res.retryAfterSeconds,
        prNumber: res.prNumber,
      });
      return { status: 'succeeded' };
    }
    if (res.status === 'failed') {
      return this.fail(
        `PR 머지 실패(${res.reason}): ${res.message}${res.prUrl ? `\nPR: ${res.prUrl}` : ''}${
          res.logTail ? `\n${res.logTail}` : ''
        }${res.files ? `\n파일: ${res.files.join(', ')}` : ''}`,
      );
    }
    this.pending.set(ctx.job.id, {
      kind: 'merge',
      mergeSha: res.mergeSha,
      pushFailed: null,
      noChanges: false,
    });
    return { status: 'succeeded' };
  }

  // ───────── 작업 종료 후: 사건 → 전이 ─────────

  private async handleEnded(job: JobRow, result: JobResult): Promise<void> {
    const outcome = this.pending.get(job.id);
    this.pending.delete(job.id);
    const ticket = getTicket(this.repo, job.ticketId);
    if (!ticket) return;
    if (result.status === 'failed') {
      // 재시도가 남았으면 T-C-05(작업은 이미 다시 큐에), 소진이면 T-C-06(action/failed).
      this.apply(
        ticket.id,
        { type: 'run_failed', retriesLeft: result.retriesLeft },
        undefined,
        (r) => {
          if (!result.retriesLeft && result.summary) {
            createComment(r, {
              ticketId: ticket.id,
              author: 'system',
              kind: 'error',
              body: `실패 원인: ${clipFailureSummary(result.summary)}`,
              source: 'server',
            });
          }
        },
      );
      return;
    }
    if (result.status !== 'succeeded' || !outcome) return;
    switch (outcome.kind) {
      case 'analyze':
        return this.onAnalyzed(ticket, outcome);
      case 'impl_plan':
        return this.onPlanned(ticket, outcome);
      case 'implement':
        return this.onImplemented(ticket, outcome);
      case 'guide':
        return this.onGuided(ticket, outcome);
      case 'children_check':
        return this.maybeFinishChildren(ticket.id);
      case 'merge':
        return this.onMerged(ticket, outcome);
      case 'merge_pr_pending':
        return this.onMergePrPending(ticket, outcome);
      case 'merge_sub':
        return this.onSubMerged(ticket, outcome);
      case 'merge_sub_resolve':
        return this.onSubResolve(ticket, outcome);
    }
  }

  /** 다음 단계 작업을 등록한다. 질문·대기·종료 상태이거나 이미 작업이 있으면 하지 않는다. */
  private registerNext(r: RepoDeps, row: TicketRow): void {
    if (row.waitingFor !== 'none') return;
    if (['done', 'canceled', 'open', 'implementing'].includes(row.status)) return;
    if (getActiveJobForTicket(r, row.id)) return;
    this.core.registerJob(r, row);
  }

  private onAnalyzed(ticket: TicketRow, o: Extract<Outcome, { kind: 'analyze' }>): void {
    const d = o.data;
    const body = [
      `**원인 요약**: ${d.causeSummary}`,
      `**영향 범위**: ${d.impactScope}`,
      `**spec 판정**: ${d.specVerdict}`,
      `**판정 근거**: ${d.verdictReason}`,
    ].join('\n');
    this.apply(
      ticket.id,
      { type: 'analysis_result', verdict: d.specVerdict },
      undefined,
      (r, row) => {
        createComment(r, {
          ticketId: ticket.id,
          author: 'ai',
          kind: 'note',
          body,
          source: 'server',
          runId: o.runId,
        });
        // 05 3.1절 아래: spec 수정 흐름은 M3 전까지 안내만 한다(전이가 `action`으로 멈춘다).
        if (row.status === 'planning' || row.status === 'spec_writing') this.registerNext(r, row);
      },
    );
  }

  private onPlanned(ticket: TicketRow, o: Extract<Outcome, { kind: 'impl_plan' }>): void {
    const parsed = normalizeImplPlan(o.data as Parameters<typeof normalizeImplPlan>[0]);
    this.apply(
      ticket.id,
      { type: 'plan_ready', confirmPlan: ticket.stopAfterPlan === 1 },
      undefined,
      (r, row) => {
        createPlanAndSubtasks(this.core, r, row, { runId: o.runId, items: parsed.items });
        this.core.systemComment(
          r,
          ticket.id,
          `구현 계획: 하위 티켓 ${parsed.items.length}개를 만들었습니다.${
            parsed.unassignedRoleCount > 0
              ? ` 역할 미지정 항목 ${parsed.unassignedRoleCount}개를 구현(공통)으로 배정했습니다.`
              : ''
          }`,
          'progress',
        );
      },
    );
  }

  /**
   * 하위 구현이 끝났을 때. 호환(전환 전) 하위 티켓은 `merge_sub` 작업을 등록한다(09 4.3절).
   * 새 하위 티켓은 메인 브랜치에 이미 commit했으므로 `merge_sub` 없이 바로 `done`으로 마친다(19 4.3절).
   */
  private async onImplemented(
    ticket: TicketRow,
    o: Extract<Outcome, { kind: 'implement' }>,
  ): Promise<void> {
    if (ticket.type !== 'subtask' || !ticket.parentId) return;
    if (isLegacySubtask(this.repo, ticket)) {
      this.core.tx((r) => {
        if (getActiveJobForTicket(r, ticket.id)) return;
        enqueueJob(r, {
          projectId: ticket.projectId,
          ticketId: ticket.id,
          kind: 'merge_sub',
          resource: 'other',
        });
      });
      return;
    }
    const parent = getTicket(this.repo, ticket.parentId);
    const project = parent ? getProject(this.repo, parent.projectId) : undefined;
    if (!parent || !project) return;
    const done = this.apply(
      ticket.id,
      { type: 'subtask_done', verifyPassed: true, mergedToParent: true },
      undefined,
      (r) => {
        markPlanItemDone(r, ticket.id, o.commitSha);
        updateTicket(r, ticket.id, { autoFixCount: 0 });
        createComment(r, {
          ticketId: parent.id,
          author: 'system',
          kind: 'progress',
          body: `하위 티켓 ${ticket.key}(${ticket.title}) 구현을 메인 브랜치에 반영했습니다.`,
          source: 'server',
        });
      },
    );
    if (!done) return;
    const remote = await hasOrigin(this.o.gitCtx.git, project.folderPath);
    const push = await pushTicketBranch(this.o.gitCtx, {
      remote,
      cwd: project.folderPath,
      ticketKey: parent.key,
      ticketId: parent.id,
    });
    if (!push.ok) {
      this.core.tx((r) =>
        this.core.systemComment(
          r,
          parent.id,
          `메인 브랜치를 원격에 push하지 못했습니다: ${push.message}`,
          'note',
        ),
      );
    }
    if (o.headBefore && o.commitSha) {
      if (await this.requestSpecApprovalAfterSubMerge(parent, ticket, o.headBefore, o.commitSha)) {
        return;
      }
    }
    this.maybeFinishChildren(parent.id);
  }

  // ───────── merge_sub(하위 → 상위) ─────────

  private async runMergeSub(ctx: JobContext): Promise<JobResult> {
    const { repo } = this;
    const job = ctx.job;
    const child = getTicket(repo, job.ticketId);
    const parent = child?.parentId ? getTicket(repo, child.parentId) : undefined;
    const project = child ? getProject(repo, child.projectId) : undefined;
    if (!child || !parent || !project) return this.fail('티켓 또는 프로젝트를 찾을 수 없음');
    const eff = this.settings(project, child);
    const parentWt = await this.ensureWorktree(ctx, parent, project, eff);
    if (!parentWt.ok) return this.fail(`상위 worktree 준비 실패: ${parentWt.message}`);
    const childBranch = getTicketBranch(repo, child.id);
    if (!childBranch) return this.fail('하위 브랜치 기록이 없음');
    const git = this.o.gitCtx.git;
    const verifyCommand = String(eff.values['verifyCommand'] ?? '').trim();
    const timeout = this.timeoutMs(eff);
    const maxRetries = Number(eff.values['maxRetries'] ?? 2);

    const res = await mergeSubIntoParent(this.o.gitCtx, {
      projectId: project.id,
      projectDir: project.folderPath,
      parentWorktree: parentWt.path,
      parentKey: parent.key,
      parentId: parent.id,
      childKey: child.key,
      childId: child.id,
      message: buildCommitMessage({
        kind: 'merge_sub',
        summary: child.title,
        ticketKey: child.key,
      }),
      ...(verifyCommand !== ''
        ? {
            runVerify: async (dir: string): Promise<CheckOutcome> => {
              const r = await this.runCommand(ctx, dir, verifyCommand, timeout);
              return r.code === 0 && !r.timedOut
                ? { ok: true }
                : { ok: false, logTail: tailLines(r.tail, 200) };
            },
          }
        : {}),
    });
    if (ctx.abortKind()) {
      return { status: 'interrupted', reason: ctx.abortKind() === 'cancel' ? 'cancel' : 'stop' };
    }
    if (res.ok) {
      let pushWarning: string | null = null;
      if (!res.resumed) {
        const remote = await hasOrigin(git, project.folderPath);
        const push = await pushTicketBranch(this.o.gitCtx, {
          remote,
          cwd: project.folderPath,
          ticketKey: parent.key,
          ticketId: parent.id,
        });
        if (!push.ok) pushWarning = push.message;
      }
      this.pending.set(job.id, {
        kind: 'merge_sub',
        mergeSha: res.mergeSha,
        resumed: res.resumed,
        pushWarning,
      });
      return { status: 'succeeded' };
    }
    if (res.reason === 'conflict' || res.reason === 'verify_failed') {
      // 19 4.4절: 자동 해결 횟수가 maxRetries를 넘으면 T-C-06.
      const next = child.autoFixCount + 1;
      if (next > maxRetries) {
        return this.fail(
          `머지 해결을 ${maxRetries}회 시도했으나 실패했습니다(${res.reason}). ${res.message}${
            res.files ? `\n파일: ${res.files.join(', ')}` : ''
          }${res.logTail ? `\n${res.logTail}` : ''}`,
        );
      }
      const actual = (
        await git.run(
          parentWt.path,
          [
            'diff',
            '--name-only',
            `refs/heads/ticket/${parent.key}...refs/heads/${childBranch.branchName}`,
          ],
          { allowFailure: true },
        )
      ).stdout
        .split('\n')
        .filter(Boolean);
      const earlier = await this.earlierMergedKeys(parentWt.path, parent.key, child.key);
      this.pending.set(job.id, {
        kind: 'merge_sub_resolve',
        reason: res.reason,
        files: res.files ?? [],
        logTail: res.logTail ?? '',
        actualFiles: actual,
        earlierKeys: earlier,
      });
      return { status: 'succeeded' };
    }
    // precondition·parent_moving·paused·git_error: 자동 해결 대상이 아니다.
    return this.fail(
      `${res.message}${res.files ? `\n파일: ${res.files.join(', ')}` : ''}`,
      res.reason === 'git_error' && job.retryCount < maxRetries,
    );
  }

  /** 상위 브랜치에 먼저 머지된 하위 티켓 키(최신순, 최대 5개) */
  private async earlierMergedKeys(
    cwd: string,
    parentKey: string,
    childKey: string,
  ): Promise<string[]> {
    const r = await this.o.gitCtx.git.run(
      cwd,
      ['log', '-n', '30', '--merges', '--format=%B%x01', `refs/heads/ticket/${parentKey}`],
      { allowFailure: true },
    );
    const keys: string[] = [];
    for (const rec of r.stdout.split('\x01')) {
      const m = /^Ticket: (\S+)$/m.exec(rec);
      if (m && m[1] !== childKey && !keys.includes(m[1]!)) keys.push(m[1]!);
      if (keys.length >= 5) break;
    }
    return keys;
  }

  /** merge_sub 성공: 하위 티켓을 `done`으로 바꾸고 하위 브랜치를 정리한다(4.3절 5·6단계). */
  private async onSubMerged(
    ticket: TicketRow,
    o: Extract<Outcome, { kind: 'merge_sub' }>,
  ): Promise<void> {
    const parent = ticket.parentId ? getTicket(this.repo, ticket.parentId) : undefined;
    const project = parent ? getProject(this.repo, parent.projectId) : undefined;
    if (!parent || !project) return;
    const childBranch = getTicketBranch(this.repo, ticket.id);
    const done = this.apply(
      ticket.id,
      { type: 'subtask_done', verifyPassed: true, mergedToParent: true },
      undefined,
      (r) => {
        markPlanItemDone(r, ticket.id, childBranch?.headCommit ?? null);
        updateTicket(r, ticket.id, { autoFixCount: 0 });
        if (o.resumed) {
          createComment(r, {
            ticketId: ticket.id,
            author: 'system',
            kind: 'progress',
            body: '머지를 이어서 진행합니다.',
            source: 'server',
          });
        }
        if (o.pushWarning) {
          createComment(r, {
            ticketId: parent.id,
            author: 'system',
            kind: 'note',
            body: `상위 브랜치를 원격에 push하지 못했습니다: ${o.pushWarning}`,
            source: 'server',
          });
        }
        createComment(r, {
          ticketId: parent.id,
          author: 'system',
          kind: 'progress',
          body: `하위 티켓 ${ticket.key}(${ticket.title}) 구현을 마치고 상위 브랜치에 머지했습니다.`,
          source: 'server',
        });
      },
    );
    if (!done) return;
    const del = await deleteMergedChildBranch(this.o.gitCtx, {
      projectDir: project.folderPath,
      worktreePath: childBranch?.worktreePath ?? null,
      childKey: ticket.key,
      parentKey: parent.key,
      childId: ticket.id,
      childDone: true,
    });
    if (!del.ok) {
      this.core.tx((r) =>
        this.core.systemComment(
          r,
          ticket.id,
          `하위 브랜치를 삭제하지 못해 보존합니다: ${del.message}`,
          'note',
        ),
      );
    }
    const wtPath = getTicketBranch(this.repo, parent.id)?.worktreePath;
    const base = wtPath
      ? (
          await this.o.gitCtx.git.run(wtPath, ['rev-parse', `${o.mergeSha}^1`], {
            allowFailure: true,
          })
        ).stdout.trim()
      : '';
    if (base && (await this.requestSpecApprovalAfterSubMerge(parent, ticket, base, o.mergeSha))) {
      return;
    }
    this.maybeFinishChildren(parent.id);
  }

  /**
   * 05 9.2절·19 4.3절: 하위 티켓이 상위에 반영한 범위(`base..head` — 새 경로는 run 전 HEAD..commit,
   * 호환 경로는 `P..M`)에서 spec이 바뀌었고 승인 기준에 해당하면
   * 상위를 `spec_approval`로 보낸다(T-NEW-09·T-ISS-12·T-ENH-12). 승인 전에는 다음 단계로 넘어가지 않는다.
   * 승인 요청을 만들었으면 true.
   */
  private async requestSpecApprovalAfterSubMerge(
    parent: TicketRow,
    child: TicketRow,
    base: string,
    head: string,
  ): Promise<boolean> {
    const cur = getTicket(this.repo, parent.id);
    if (!cur || !['implementing', 'documenting'].includes(cur.status)) return false;
    const wt = getTicketBranch(this.repo, parent.id)?.worktreePath;
    const project = getProject(this.repo, parent.projectId);
    if (!wt || !project) return false;
    const git = this.o.gitCtx.git;
    const facts = await collectSpecDiffFacts(git, wt, base, head);
    const impacts = this.subImpacts.get(child.id) ?? [];
    this.subImpacts.delete(child.id);
    if (facts.files.length === 0) return false;
    const eff = this.settings(project, cur);
    const configured = String(eff.values['onConflict'] ?? 'ask') as 'ask' | 'pause' | 'auto';
    const autoDecided =
      effectiveOnConflict('implement', configured, cur.origin === 'system') === 'auto' &&
      (await decisionsAddedSince(git, wt, base, head));
    const judged = judgeSpecApproval({
      facts,
      impacts,
      autoDecided,
      alwaysApprove: cur.alwaysApproveSpec === 1,
    });
    if (!judged.required) {
      this.core.tx((r) =>
        this.core.systemComment(
          r,
          parent.id,
          `승인 생략: ${child.key}의 spec 변경(${facts.files.length}개 문서, ${facts.changedLines}줄)이 05 9.2절의 어느 기준(APC-1~7)에도 해당하지 않습니다.`,
          'note',
        ),
      );
      return false;
    }
    const defaultBranch = String(eff.values['git.defaultBranch'] ?? 'main');
    const t = await collectSpecTargets(git, wt, defaultBranch);
    const applied = this.apply(parent.id, { type: 'spec_changed' }, undefined, (r) => {
      createSpecApprovalRequest(r, parent, {
        commitSha: t.commitSha,
        targets: t.targets,
        returnStatus: cur.status as 'implementing' | 'documenting',
        criteria: judged.criteria,
      });
    });
    return Boolean(applied);
  }

  /** merge_sub 충돌·검증 실패: `error` 코멘트, 횟수·`changeFiles` 갱신, 같은 하위 티켓의 해결 run 등록(5.3절). */
  private onSubResolve(
    ticket: TicketRow,
    o: Extract<Outcome, { kind: 'merge_sub_resolve' }>,
  ): void {
    const parent = ticket.parentId ? getTicket(this.repo, ticket.parentId) : undefined;
    if (!parent) return;
    this.core.tx((r) => {
      const cur = getTicket(r, ticket.id);
      if (!cur) return;
      const merged = new Set<string>(JSON.parse(cur.changeFilesJson ?? '[]') as string[]);
      for (const f of [...o.actualFiles, ...o.files]) merged.add(f);
      updateTicket(r, ticket.id, {
        autoFixCount: cur.autoFixCount + 1,
        changeFilesJson: JSON.stringify([...merged]),
      });
      createComment(r, {
        ticketId: ticket.id,
        author: 'system',
        kind: 'error',
        body:
          o.reason === 'conflict'
            ? `상위 브랜치 머지 충돌: ${o.files.join(', ')}${
                o.earlierKeys.length > 0 ? `\n먼저 머지한 티켓: ${o.earlierKeys.join(', ')}` : ''
              }\n충돌 해결 작업을 이어서 실행합니다.`
            : `상위 브랜치와 합친 결과의 verifyCommand가 실패했습니다.\n${o.logTail}\n수정 작업을 이어서 실행합니다.`,
        source: 'server',
      });
      const payload: ResolvePayload = {
        resolve: {
          reason: o.reason,
          files: o.files,
          logTail: o.logTail,
          parentKey: parent.key,
          earlierKeys: o.earlierKeys,
        },
      };
      enqueueJob(r, {
        projectId: cur.projectId,
        ticketId: cur.id,
        kind: 'implement',
        resource: 'ai',
        persona: assignPersona('implement', { ticketPersona: cur.persona }),
        payload,
      });
    });
  }

  /** 8.3절: 모든 하위 티켓이 끝났으면 상위를 `merging`으로 넘기고 머지 작업을 등록한다. */
  private maybeFinishChildren(parentId: string): void {
    this.apply(
      parentId,
      { type: 'children_done' },
      (r, row) => {
        const kids = listSubtasks(r, row.id).filter((k) => k.status !== 'canceled');
        return {
          children: {
            nonCanceled: kids.length,
            allDone: kids.every((k) => k.status === 'done'),
            hasActiveJobs: kids.some((k) => getActiveJobForTicket(r, k.id) !== undefined),
          },
        };
      },
      (r, row) => this.registerNext(r, row),
    );
  }

  /** 05 4절 T-NEW-11: 가이드 작성이 끝나면 `merging`으로 넘기고 머지 작업을 등록한다. */
  private onGuided(ticket: TicketRow, o: Extract<Outcome, { kind: 'guide' }>): void {
    this.apply(
      ticket.id,
      {
        type: 'guide_done',
        docsUpdated: o.update === 'updated',
        ...(o.update === 'not_needed' ? { notNeededReason: o.reason } : {}),
      },
      undefined,
      (r, row) => {
        this.core.systemComment(
          r,
          ticket.id,
          o.update === 'updated'
            ? '설치·사용 가이드(docs/install.md, docs/usage.md)를 작성했습니다.'
            : `가이드 갱신이 필요 없다고 판단했습니다: ${o.reason}`,
          'progress',
        );
        this.registerNext(r, row);
      },
    );
  }

  /** 11절: 필수 검사·머지 큐 대기 — 같은 티켓에 60초 뒤로 예약한 새 `merge` 작업을 등록한다. */
  private onMergePrPending(
    ticket: TicketRow,
    o: Extract<Outcome, { kind: 'merge_pr_pending' }>,
  ): void {
    this.core.tx((r) => {
      if (getActiveJobForTicket(r, ticket.id)) return;
      enqueueJob(r, {
        projectId: ticket.projectId,
        ticketId: ticket.id,
        kind: 'merge',
        resource: 'other',
        notBeforeAt: r.clock.now() + o.retryAfterSeconds * 1000,
        payload: { prWait: { since: o.since } },
      });
    });
  }

  private async onMerged(ticket: TicketRow, o: Extract<Outcome, { kind: 'merge' }>): Promise<void> {
    const project = getProject(this.repo, ticket.projectId);
    if (!project) return;
    if (o.pushFailed) {
      this.apply(ticket.id, { type: 'push_failed' });
      return;
    }
    const done = this.apply(ticket.id, { type: 'merge_done' }, undefined, (r) =>
      this.core.systemComment(
        r,
        ticket.id,
        `기본 브랜치에 머지했습니다(${o.mergeSha.slice(0, 8)}).`,
        'progress',
      ),
    );
    if (!done) return;
    // 09 7절: 머지가 확인된 브랜치만 지운다. 못 지우면 경고만 남기고 `done`을 유지한다.
    const branch = getTicketBranch(this.repo, ticket.id);
    const eff = this.settings(project, ticket);
    const remote = await hasOrigin(this.o.gitCtx.git, project.folderPath);
    const del = await deleteMergedTicketBranch(this.o.gitCtx, {
      projectId: project.id,
      projectDir: project.folderPath,
      worktreePath: branch?.worktreePath ?? null,
      ticketKey: ticket.key,
      ticketId: ticket.id,
      defaultBranch: String(eff.values['git.defaultBranch'] ?? 'main'),
      remote,
      ticketDone: true,
    });
    if (!del.ok) {
      this.core.tx((r) =>
        this.core.systemComment(
          r,
          ticket.id,
          `브랜치를 삭제하지 못해 보존합니다: ${del.message}`,
          'note',
        ),
      );
    }
  }
}

export type { Persona };
