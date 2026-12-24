import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { and, eq, isNull } from 'drizzle-orm';
import {
  aiOutputJsonSchema,
  type AiJobKind,
  type AiOutputEnvelope,
  type Persona,
  type SpecPlanDocument,
} from '@devserver/shared';
import type { AiAdapter } from '../../adapters/ai/claude-adapter.js';
import { buildClaudeEnv } from '../../adapters/ai/build-claude-args.js';
import type { Spawner } from '../../adapters/process/spawn.js';
import { loadEffectiveSettings, snapshotEffective } from '../../config/index.js';
import type { EffectiveSettings } from '../../config/merge.js';
import {
  createAiSession,
  createComment,
  finishRun,
  getActiveJobForTicket,
  getProject,
  getTicket,
  getTicketBranch,
  latestResumableSession,
  listComments,
  markDecisionCommitted,
  startRun,
  touchAiSession,
  type JobRow,
  type ProjectRow,
  type RepoDeps,
  type TicketRow,
} from '../../db/repos/index.js';
import { planItems, plans } from '../../db/schema/index.js';
import { checkChangeScope } from '../../engine/change-scope.js';
import {
  buildAnswerResumePrompt,
  createQuestion,
  findAnswerContext,
  writeDecisionRecord,
} from '../../engine/decision.js';
import {
  buildCommitMessage,
  commitWorktree,
  createTicketWorktree,
  parseStatusZ,
  type GitContext,
} from '../../engine/git/index.js';
import { checkKindSpecific, judgeRun, type JudgeResult } from '../../engine/judge.js';
import { classifyEnvError } from '../../engine/env-errors.js';
import type {
  ExecutorMap,
  JobContext,
  JobExecutor,
  JobResult,
  RunnerHooks,
} from '../../engine/job-runner.js';
import type { LimitCoordinator } from '../../engine/limit-wait.js';
import { detectLimit } from '../../engine/limit-detect.js';
import { readAiOutput, type ContractError } from '../../engine/output-contract.js';
import { makeSetupRunner } from '../../engine/setup-runner.js';
import { clipFailureSummary } from '../failure-text.js';
import { assignPersona } from '../../engine/persona/assign.js';
import { decideNext } from '../../engine/retry.js';
import type { ModuleLogger } from '../../logging/index.js';
import { portRangeOfSlot } from '../../queue/test-ports.js';
import {
  assembleFirstPrompt,
  assembleResumePrompt,
  effectiveOnConflict,
} from '../../prompts/index.js';
import type { WorkflowEvent } from '../events.js';
import { Outbox, type TicketCore } from '../ticket-core.js';
import type { WorkflowContext } from '../types.js';
import {
  collectSpecDiffFacts,
  decisionsAddedSince,
  judgeSpecApproval,
  specMergeBase,
} from './approval-judge.js';
import { collectSpecTargets, createSpecApprovalRequest } from './approval.js';
import { orderSpecPlan, validateSpecPlanGraph } from './plan.js';

// 06 5절(FR-SPEC-6)·05 4절: spec 생성 4단계(`generate_spec.bash` 승계).
//   ① 문서 계획(spec_plan) → ② 문서별 작성·자기 검증(spec_doc) → ③ 충돌 검사(spec_cross_check) → ④ 최적화·인덱스(spec_optimize)
// 티켓 상태 `spec_writing`의 작업(`spec_plan`)이 ①②를, `spec_review`의 작업(`spec_cross_check`)이 ③④를 맡는다.
// 완료한 문서는 `plans`·`plan_items`(kind=spec)에 남아 재시작·재시도 때 다시 쓰지 않는다.
// 전이는 `IssueFlow`와 같이 작업이 `jobs`에 반영된 직후(`onJobEnded`)에 한다.

type SpecKind = Extract<AiJobKind, 'spec_plan' | 'spec_doc' | 'spec_cross_check' | 'spec_optimize'>;

export interface SpecFlowOptions {
  core: TicketCore;
  ai: AiAdapter;
  gitCtx: GitContext;
  /** 새 worktree의 `setupCommand` 실행용. 없으면 setup을 건너뛴다 */
  spawner?: Spawner;
  dataRoot: string;
  homeDir: string;
  log: ModuleLogger;
  limits?: () => LimitCoordinator | undefined;
  personaDir?: string;
}

type Outcome =
  { kind: 'written'; docs: number } | { kind: 'reviewed'; skipped: boolean; impacts: unknown[] };

/** 한 번의 AI run과 판정 결과. `result`면 작업을 그 결과로 끝내야 한다. */
type RunOutcome =
  | {
      t: 'ok';
      runId: string;
      summary: string;
      data: Record<string, unknown> | undefined;
      changed: string[];
      commitSha: string | null;
    }
  | { t: 'end'; result: JobResult };

interface RunParams {
  kind: SpecKind;
  persona: Persona;
  cwd: string;
  eff: EffectiveSettings;
  ticket: TicketRow;
  project: ProjectRow;
  job: JobRow;
  ctx: JobContext;
  materials: string;
  readOnly: boolean;
  doc?: SpecPlanDocument;
  /** 결과 `data`의 추가 검증(오류면 형식 재요청) */
  extraErrors?: (data: Record<string, unknown> | undefined) => ContractError[];
  commit?: { summary: string; action: 'write' | 'cross-check' | 'optimize' };
  consumeAnswer: boolean;
}

const DOC_ACTION_LABEL = { create: '작성', modify: '수정', delete: '삭제' } as const;
const TICKET_TYPES_APPROVAL_MANDATORY = ['new_dev'];

function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

export class SpecFlow {
  private readonly core: TicketCore;
  private readonly repo: RepoDeps;
  private readonly pending = new Map<string, Outcome>();
  private readonly tasks = new Set<Promise<void>>();

  constructor(private readonly o: SpecFlowOptions) {
    this.core = o.core;
    this.repo = o.core.repo;
  }

  executors(): ExecutorMap {
    const wrap = (fn: (ctx: JobContext) => Promise<JobResult>): JobExecutor => ({ execute: fn });
    return {
      spec_plan: wrap((ctx) => this.runWriting(ctx)),
      spec_cross_check: wrap((ctx) => this.runReview(ctx)),
    };
  }

  /** 이 흐름이 맡는 작업 종류 */
  static owns(kind: string): boolean {
    return kind === 'spec_plan' || kind === 'spec_cross_check';
  }

  hooks(): Pick<RunnerHooks, 'onJobEnded'> {
    return {
      onJobEnded: (job, result) => {
        const p = this.handleEnded(job, result)
          .catch((err: unknown) =>
            this.o.log.error('spec.ended_failed', '작업 결과를 티켓에 반영하지 못했습니다.', {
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
      this.o.log.warn('spec.transition_rejected', '티켓 전이를 적용하지 못했습니다.', {
        err,
        ticketId,
        event: event.type,
      });
      return null;
    }
  }

  private fail(summary: string, retriesLeft = false): JobResult {
    return { status: 'failed', retriesLeft, summary };
  }

  private async ensureWorktree(
    ctx: JobContext,
    ticket: TicketRow,
    project: ProjectRow,
    eff: EffectiveSettings,
  ): Promise<{ ok: true; path: string } | { ok: false; message: string }> {
    const res = await createTicketWorktree(this.o.gitCtx, {
      projectId: project.id,
      projectDir: project.folderPath,
      slug: project.slug,
      worktreeRoot: String(eff.values['worktreeRoot']),
      ticketKey: ticket.key,
      ticketId: ticket.id,
      defaultBranch: String(eff.values['git.defaultBranch'] ?? 'main'),
      copyFiles: (eff.values['worktreeCopyFiles'] as string[] | undefined) ?? [],
      ...(this.o.spawner
        ? {
            runSetup: makeSetupRunner({
              spawner: this.o.spawner,
              command: eff.values['setupCommand'],
              timeoutMs: Math.max(1, Number(eff.values['commandTimeoutMinutes'] ?? 30)) * 60_000,
              env: buildClaudeEnv({ base: process.env, claudeEnv: {}, portSlot: ctx.portSlot }),
              ctx,
            }),
          }
        : {}),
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

  private comment(ticketId: string, body: string, runId?: string): void {
    createComment(this.repo, {
      ticketId,
      author: 'ai',
      kind: 'progress',
      body,
      source: 'server',
      ...(runId ? { runId } : {}),
    });
  }

  private nonEmptyFile(cwd: string, rel: string): boolean {
    try {
      return fs.statSync(path.join(cwd, rel)).size > 0;
    } catch {
      return false;
    }
  }

  // ───────── 입력 자료 ─────────

  /** 반려 사유·그 뒤의 관리자 note·현재 diff 목록(10.1절 재작업 입력) */
  private reworkMaterials(ticket: TicketRow): string {
    if (ticket.specRejected !== 1) return '';
    const comments = listComments(this.repo, ticket.id);
    let lastRejection = -1;
    comments.forEach((c, i) => {
      if (c.kind === 'rejection') lastRejection = i;
    });
    if (lastRejection < 0) return '';
    const rej = comments[lastRejection];
    const notes = comments
      .slice(lastRejection + 1)
      .filter((c) => c.author === 'admin' && c.kind === 'note')
      .map((c) => `- ${c.body}`);
    return [
      '반려 후 재작업이다. 계획에는 고칠 문서만 넣는다.',
      `반려 사유:\n${rej?.body ?? ''}`,
      notes.length > 0 ? `반려 뒤 관리자 코멘트:\n${notes.join('\n')}` : '',
    ]
      .filter((s) => s !== '')
      .join('\n\n');
  }

  private async existingDocs(cwd: string): Promise<string[]> {
    const r = await this.o.gitCtx.git.run(cwd, ['ls-files', '--', 'spec/'], { allowFailure: true });
    return r.stdout
      .split('\n')
      .map((s) => s.trim())
      .filter((s) => s.endsWith('.md'));
  }

  private ticketMaterials(ticket: TicketRow): string {
    const parts = [`티켓: ${ticket.key} (${ticket.type}) ${ticket.title}`];
    if (ticket.description.trim()) parts.push(`요구사항:\n${ticket.description}`);
    const notes = listComments(this.repo, ticket.id).filter(
      (c) => c.author === 'admin' && c.kind === 'note',
    );
    if (notes.length > 0)
      parts.push(`관리자 코멘트:\n${notes.map((c) => `- ${c.body}`).join('\n')}`);
    return parts.join('\n\n');
  }

  // ───────── 한 번의 AI run ─────────

  private async runOnce(p: RunParams): Promise<RunOutcome> {
    const { repo } = this;
    const { kind, job, ticket, project, eff, cwd, ctx } = p;
    const persona = p.persona;
    const configured = String(eff.values['onConflict'] ?? 'ask') as 'ask' | 'pause' | 'auto';
    const onConflict = effectiveOnConflict(kind, configured, ticket.origin === 'system');
    const ports = portRangeOfSlot(job.portSlot ?? 0);
    const maxRetries = Number(eff.values['maxRetries'] ?? 2);
    const decisionsPath = fs.existsSync(path.join(cwd, 'decisions.md'))
      ? path.join(cwd, 'decisions.md')
      : null;

    const answer = p.consumeAnswer ? findAnswerContext(repo, ticket.id) : undefined;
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
            writeScope: p.readOnly
              ? '없음(파일을 바꾸지 않는다)'
              : "작업 폴더의 'spec/'과 'decisions.md'",
            portBase: ports.portBase,
            portEnd: ports.portEnd,
            persona,
            projectPersonaInstruction: str(eff.values[`personas.${persona}.instructions`]) || null,
            onConflict,
            selfIncident: ticket.origin === 'system',
            decisionsPath,
            ...(p.doc
              ? {
                  docPath: p.doc.path,
                  docAction: DOC_ACTION_LABEL[p.doc.action],
                }
              : {}),
            inputMaterials: p.materials,
            ...(this.o.personaDir ? { personaDir: this.o.personaDir } : {}),
          });
    if (answer && resume && !p.readOnly) {
      await writeDecisionRecord(cwd, {
        date: new Date(repo.clock.now()).toISOString().slice(0, 10),
        ticketKey: ticket.key,
        summary: answer.request.summary,
        answer: answer.answerLabel,
      });
    }
    const model =
      (p.readOnly ? (eff.values['planModel'] as string | null) : null) ??
      (eff.values['model'] as string | null) ??
      null;
    const maxTurns = Number(eff.values['maxTurns.spec'] ?? 30);
    let formatRetried = false;

    for (;;) {
      const logDir = path.join(this.o.dataRoot, 'logs', 'runs', repo.ids.next());
      const headBefore =
        (
          await this.o.gitCtx.git.run(cwd, ['rev-parse', 'HEAD'], { allowFailure: true })
        ).stdout.trim() || null;
      const run = startRun(repo, {
        jobId: job.id,
        projectId: project.id,
        ticketId: ticket.id,
        sessionId,
        persona,
        config: JSON.parse(snapshotEffective(eff)) as unknown,
        input: { kind, onConflict, maxRetries, ...(p.doc ? { docPath: p.doc.path } : {}) },
        logDir,
        model,
        headBefore,
      });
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
        readOnly: p.readOnly,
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

      // 변경 범위 검사(7.1절 7번): spec 단계 run은 `spec/`과 `decisions.md`만 바꿀 수 있다.
      let outOfScope: string[] = [];
      let changed: string[] = [];
      if (res.outcome !== 'aborted') {
        changed = await this.changedFiles(cwd);
        const scope = checkChangeScope({
          jobKind: kind,
          files: changed.map((f) => ({ path: f })),
        });
        outOfScope = [...new Set(scope.violations.map((v) => v.path).filter(Boolean))];
        if (outOfScope.length > 0) {
          await this.revert(cwd, outOfScope);
          changed = changed.filter((c) => !outOfScope.includes(c));
        }
      }

      let output =
        s.sawResult && !s.isError
          ? readAiOutput(kind, s, {
              ...(p.doc
                ? {
                    docPath: p.doc.path,
                    docAction: p.doc.action,
                    criteriaCount: p.doc.criteria.length,
                  }
                : {}),
            })
          : null;
      let data: Record<string, unknown> | undefined;
      if (output?.ok) {
        data = output.value.data as Record<string, unknown> | undefined;
        const extra = output.value.outcome === 'completed' ? (p.extraErrors?.(data) ?? []) : [];
        if (extra.length > 0) output = { ok: false, errors: extra };
      }

      const checks = Array.isArray(data?.['checks'])
        ? (data?.['checks'] as { passed: boolean }[])
        : [];
      const kindCheck = checkKindSpecific({
        kind,
        ...(p.doc
          ? {
              docAction: p.doc.action,
              docNonEmpty: this.nonEmptyFile(cwd, p.doc.path),
              docExists: fs.existsSync(path.join(cwd, p.doc.path)),
              checks,
            }
          : {}),
        specReadmeNonEmpty: this.nonEmptyFile(cwd, 'spec/README.md'),
      });

      // commit(INH-03): 서버가 한다. 변경이 없으면 만들지 않는다.
      let commit: { ok: boolean; message?: string } = { ok: true };
      let commitSha: string | null = null;
      if (
        p.commit &&
        output?.ok === true &&
        output.value.outcome === 'completed' &&
        outOfScope.length === 0 &&
        kindCheck.ok
      ) {
        const branch = getTicketBranch(repo, ticket.id);
        const c = await commitWorktree(this.o.gitCtx, {
          projectId: project.id,
          worktreePath: cwd,
          ...(branch ? { expectedBranch: branch.branchName } : {}),
          message: buildCommitMessage({
            kind: 'spec',
            summary: p.commit.summary,
            ticketKey: ticket.key,
            runId: run.id,
            specAction: p.commit.action,
          }),
          ticketId: ticket.id,
          runId: run.id,
          origin: 'server',
        });
        commit = c.ok ? { ok: true } : { ok: false, message: c.message };
        commitSha = c.ok && c.committed ? c.sha : null;
      }

      const judged: JudgeResult = judgeRun({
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
        verify: { ran: false, exitCode: null },
        commit,
      });

      switch (judged.verdict) {
        case 'interrupted':
          finishRun(repo, run.id, {
            status: 'interrupted',
            interruptReason: judged.interruptReason ?? 'server',
            exitCode: res.exitCode,
          });
          if (judged.envError) touchAiSession(repo, sessionId, { resumable: false });
          return {
            t: 'end',
            result: judged.envError
              ? { status: 'interrupted', reason: 'environment', detail: judged.reason }
              : { status: 'interrupted', reason: judged.interruptReason ?? 'server' },
          };
        case 'limit_reached': {
          finishRun(repo, run.id, {
            status: 'failed',
            exitCode: res.exitCode,
            failureSummary: '사용량 한도',
          });
          const coordinator = this.o.limits?.();
          if (!coordinator) return { t: 'end', result: { status: 'waiting', reason: 'action' } };
          const h = coordinator.handle(job, limit);
          this.apply(ticket.id, { type: 'limit_reached', exhausted: h.exhausted });
          return { t: 'end', result: h.result };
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
          if (!decision) return { t: 'end', result: this.fail('결정 요청에 선택지가 없음') };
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
          return {
            t: 'end',
            result:
              (created as ReturnType<typeof createQuestion> | null)?.result ??
              this.fail('질문 생성 실패'),
          };
        }
        case 'failed': {
          finishRun(repo, run.id, {
            status: 'failed',
            exitCode: res.exitCode,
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
          const next = decideNext(judged, { retryCount: job.retryCount, maxRetries });
          touchAiSession(repo, sessionId, { resumable: false });
          return {
            t: 'end',
            result: this.fail(`${judged.reason} (run ${run.id})`, next.action === 'retry'),
          };
        }
        case 'succeeded': {
          finishRun(repo, run.id, {
            status: 'succeeded',
            exitCode: res.exitCode,
            turns: s.turns,
            costUsd: s.costUsd,
            headAfter: commitSha,
            result: output?.ok ? output.value : null,
          });
          touchAiSession(repo, sessionId);
          if (answer?.needsRecord)
            markDecisionCommitted(repo, answer.request.id, commitSha ?? 'none');
          const env = (output as { ok: true; value: AiOutputEnvelope }).value;
          return { t: 'ok', runId: run.id, summary: env.summary, data, changed, commitSha };
        }
      }
    }
  }

  // ───────── ①② 문서 계획·작성 ─────────

  private livePlan(ticketId: string) {
    const plan = this.repo.db
      .select()
      .from(plans)
      .where(and(eq(plans.ticketId, ticketId), eq(plans.kind, 'spec'), isNull(plans.supersededAt)))
      .get();
    if (!plan) return null;
    const items = this.repo.db.select().from(planItems).where(eq(planItems.planId, plan.id)).all();
    return { plan, items };
  }

  private savePlan(ticketId: string, runId: string, docs: readonly SpecPlanDocument[]): void {
    const r = this.repo;
    const prev = r.db
      .select()
      .from(plans)
      .where(and(eq(plans.ticketId, ticketId), eq(plans.kind, 'spec')))
      .all();
    const revision = prev.reduce((m, p) => Math.max(m, p.revision), 0) + 1;
    r.db.transaction((tx) => {
      const now = r.clock.now();
      for (const p of prev) {
        if (p.supersededAt === null)
          tx.update(plans).set({ supersededAt: now }).where(eq(plans.id, p.id)).run();
      }
      const plan = tx
        .insert(plans)
        .values({
          id: r.ids.next(),
          ticketId,
          kind: 'spec',
          revision,
          sourceRunId: runId,
          resultHash: createHash('sha256').update(JSON.stringify(docs)).digest('hex'),
          createdAt: now,
        })
        .returning()
        .get();
      for (const d of docs) {
        tx.insert(planItems)
          .values({
            id: r.ids.next(),
            planId: plan.id,
            seq: d.seq,
            title: d.title,
            detailJson: JSON.stringify(d),
            docPath: d.path,
            docAction: d.action,
          })
          .run();
      }
    });
  }

  private async runWriting(ctx: JobContext): Promise<JobResult> {
    const { repo } = this;
    const job = ctx.job;
    const ticket = getTicket(repo, job.ticketId);
    const project = ticket ? getProject(repo, ticket.projectId) : undefined;
    if (!ticket || !project) return this.fail('티켓 또는 프로젝트를 찾을 수 없음');

    // T-NEW-01: 작업이 배정되면 `open`에서 `spec_writing`으로 넘어간다.
    if (ticket.status === 'open') {
      const moved = this.apply(ticket.id, { type: 'assign' }, () => ({
        dependenciesDone: true,
        subtaskStartable: true,
      }));
      if (!moved) return this.fail('작업 배정 전이가 거부됨');
    }
    const eff = this.settings(project, ticket);
    const wt = await this.ensureWorktree(ctx, ticket, project, eff);
    if (!wt.ok) return this.fail(`worktree 준비 실패: ${wt.message}`);
    const cwd = wt.path;
    let consumeAnswer = true;

    // ① 문서 계획 — 이미 쓰던 계획이 있으면 이어간다.
    let live = this.livePlan(ticket.id);
    if (!live) {
      const existing = await this.existingDocs(cwd);
      const materials = [
        '작업 유형: spec_plan',
        this.ticketMaterials(ticket),
        ticket.type === 'new_dev'
          ? '필요한 문서 세트 전체를 계획한다.'
          : '바꾸거나 추가·삭제할 문서만 계획한다.',
        existing.length > 0
          ? `현재 spec 문서:\n${existing.map((e) => `- ${e}`).join('\n')}`
          : '현재 spec 문서: 없음',
        this.reworkMaterials(ticket),
      ]
        .filter((s) => s !== '')
        .join('\n\n');
      const planned = await this.runOnce({
        kind: 'spec_plan',
        persona: assignPersona('spec_plan'),
        cwd,
        eff,
        ticket,
        project,
        job,
        ctx,
        materials,
        readOnly: true,
        consumeAnswer,
        extraErrors: (data) => {
          const docs = (data?.['documents'] ?? []) as SpecPlanDocument[];
          return validateSpecPlanGraph(docs);
        },
      });
      consumeAnswer = false;
      if (planned.t === 'end') return planned.result;
      const docs = (planned.data?.['documents'] ?? []) as SpecPlanDocument[];
      this.savePlan(ticket.id, planned.runId, docs);
      this.comment(ticket.id, `문서 계획: ${docs.length}개 문서를 작성합니다.`, planned.runId);
      live = this.livePlan(ticket.id);
    }
    if (!live) return this.fail('문서 계획을 저장하지 못함');

    // ② 문서별 작성·자기 검증 — 의존 순서, 완료한 항목은 건너뛴다.
    const docs = live.items.map((i) => ({
      itemId: i.id,
      state: i.state,
      doc: JSON.parse(i.detailJson) as SpecPlanDocument,
    }));
    const ordered = orderSpecPlan(
      docs.map((d) => ({ ...d, seq: d.doc.seq, dependsOn: d.doc.dependsOn })),
    );
    const total = ordered.length;
    for (let idx = 0; idx < ordered.length; idx++) {
      const item = ordered[idx] as (typeof ordered)[number];
      if (item.state === 'done') continue;
      const doc = item.doc;
      const persona = assignPersona('spec_doc', { docPath: doc.path });
      const depPaths = doc.dependsOn
        .map((s) => docs.find((d) => d.doc.seq === s)?.doc.path)
        .filter((x): x is string => !!x);
      const materials = [
        '작업 유형: spec_doc',
        this.ticketMaterials(ticket),
        [
          `문서: ${doc.title}`,
          `경로: ${doc.path}`,
          `작업: ${DOC_ACTION_LABEL[doc.action]}`,
          `목적: ${doc.purpose}`,
          `포함할 내용:\n${doc.contents.map((c) => `- ${c}`).join('\n')}`,
          `의존 문서(먼저 읽는다): ${depPaths.length > 0 ? depPaths.join(', ') : '없음'}`,
          `검증 기준(모두 checks에 담는다):\n${doc.criteria.map((c, n) => `${n + 1}. ${c}`).join('\n')}`,
        ].join('\n'),
        this.reworkMaterials(ticket),
      ]
        .filter((s) => s !== '')
        .join('\n\n');
      const out = await this.runOnce({
        kind: 'spec_doc',
        persona,
        cwd,
        eff,
        ticket,
        project,
        job,
        ctx,
        materials,
        readOnly: false,
        doc,
        consumeAnswer,
        commit: { summary: doc.title, action: 'write' },
      });
      consumeAnswer = false;
      if (out.t === 'end') return out.result;
      this.repo.db
        .update(planItems)
        .set({ state: 'done', commitSha: out.commitSha })
        .where(eq(planItems.id, item.itemId))
        .run();
      this.comment(
        ticket.id,
        `문서 ${idx + 1}/${total} 작성 완료: ${doc.path}${
          out.commitSha ? ` (${out.commitSha.slice(0, 7)})` : ''
        }`,
        out.runId,
      );
      const flags = out.data?.['specImpact'];
      this.impactOf(job.id).push(flags);
    }
    // 계획을 모두 끝냈으므로 다음 재작업은 새 계획에서 시작한다.
    this.repo.db
      .update(plans)
      .set({ supersededAt: repo.clock.now() })
      .where(eq(plans.id, live.plan.id))
      .run();
    this.pending.set(job.id, { kind: 'written', docs: total });
    return { status: 'succeeded' };
  }

  private readonly impacts = new Map<string, unknown[]>();
  private impactOf(jobId: string): unknown[] {
    let a = this.impacts.get(jobId);
    if (!a) this.impacts.set(jobId, (a = []));
    return a;
  }

  // ───────── ③④ 충돌 검사·최적화 ─────────

  private async runReview(ctx: JobContext): Promise<JobResult> {
    const { repo } = this;
    const job = ctx.job;
    const ticket = getTicket(repo, job.ticketId);
    const project = ticket ? getProject(repo, ticket.projectId) : undefined;
    if (!ticket || !project) return this.fail('티켓 또는 프로젝트를 찾을 수 없음');
    const eff = this.settings(project, ticket);
    const wantCross = eff.values['specCrossCheck'] !== false;
    const wantOptimize = eff.values['specOptimize'] !== false;
    if (!wantCross && !wantOptimize) {
      // 06 5절: 둘 다 꺼져 있으면 시스템이 즉시 전이하고 생략 사실을 코멘트에 남긴다.
      this.pending.set(job.id, { kind: 'reviewed', skipped: true, impacts: [] });
      return { status: 'succeeded' };
    }
    const wt = await this.ensureWorktree(ctx, ticket, project, eff);
    if (!wt.ok) return this.fail(`worktree 준비 실패: ${wt.message}`);
    const cwd = wt.path;
    const impacts: unknown[] = [];
    let consumeAnswer = true;

    const stages: { kind: 'spec_cross_check' | 'spec_optimize'; label: string }[] = [];
    if (wantCross) stages.push({ kind: 'spec_cross_check', label: '충돌 검사' });
    else this.comment(ticket.id, '문서 간 충돌 검사(specCrossCheck)는 설정에 따라 생략했습니다.');
    if (wantOptimize) stages.push({ kind: 'spec_optimize', label: '최적화·인덱스' });
    else this.comment(ticket.id, '최적화·인덱스(specOptimize)는 설정에 따라 생략했습니다.');

    for (const st of stages) {
      const docs = await this.existingDocs(cwd);
      const materials = [
        `작업 유형: ${st.kind}`,
        this.ticketMaterials(ticket),
        `spec 문서 목록(모두 읽는다):\n${docs.map((d) => `- ${d}`).join('\n')}`,
      ].join('\n\n');
      const out = await this.runOnce({
        kind: st.kind,
        persona: assignPersona(st.kind),
        cwd,
        eff,
        ticket,
        project,
        job,
        ctx,
        materials,
        readOnly: false,
        consumeAnswer,
        commit: {
          summary: st.kind === 'spec_cross_check' ? '문서 간 충돌 검사 반영' : '문서 최적화와 색인',
          action: st.kind === 'spec_cross_check' ? 'cross-check' : 'optimize',
        },
      });
      consumeAnswer = false;
      if (out.t === 'end') return out.result;
      impacts.push(out.data?.['specImpact']);
      this.comment(
        ticket.id,
        `${st.label} 완료${out.commitSha ? ` (${out.commitSha.slice(0, 7)})` : ': 변경 없음'}`,
        out.runId,
      );
    }
    this.pending.set(job.id, { kind: 'reviewed', skipped: false, impacts });
    return { status: 'succeeded' };
  }

  // ───────── 작업 종료 후: 사건 → 전이 ─────────

  private async handleEnded(job: JobRow, result: JobResult): Promise<void> {
    const outcome = this.pending.get(job.id);
    this.pending.delete(job.id);
    const writingImpacts = this.impacts.get(job.id) ?? [];
    this.impacts.delete(job.id);
    const ticket = getTicket(this.repo, job.ticketId);
    if (!ticket) return;
    if (result.status === 'failed') {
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
    if (outcome.kind === 'written') {
      this.apply(ticket.id, { type: 'spec_written' }, undefined, (r, row) => {
        this.core.systemComment(
          r,
          ticket.id,
          `문서 ${outcome.docs}개 작성을 마쳤습니다. 검토 단계로 넘어갑니다.`,
          'progress',
        );
        // 쓰기 단계의 specImpact는 검토 단계 판정에 합친다.
        this.rememberImpacts(ticket.id, writingImpacts);
        this.registerNext(r, row);
      });
      return;
    }
    await this.onReviewed(ticket, outcome);
  }

  private readonly carried = new Map<string, unknown[]>();
  private rememberImpacts(ticketId: string, impacts: unknown[]): void {
    this.carried.set(ticketId, impacts);
  }

  private registerNext(r: RepoDeps, row: TicketRow): void {
    if (row.waitingFor !== 'none') return;
    if (['done', 'canceled', 'open'].includes(row.status)) return;
    if (getActiveJobForTicket(r, row.id)) return;
    this.core.registerJob(r, row);
  }

  private async onReviewed(
    ticket: TicketRow,
    o: Extract<Outcome, { kind: 'reviewed' }>,
  ): Promise<void> {
    const project = getProject(this.repo, ticket.projectId);
    if (!project) return;
    const cur = getTicket(this.repo, ticket.id) as TicketRow;
    const eff = this.settings(project, cur);
    const branch = getTicketBranch(this.repo, ticket.id);
    const cwd = branch?.worktreePath;
    if (!cwd) {
      this.apply(ticket.id, { type: 'run_failed', retriesLeft: false });
      return;
    }
    const defaultBranch = String(eff.values['git.defaultBranch'] ?? 'main');
    const t = await collectSpecTargets(this.o.gitCtx.git, cwd, defaultBranch);

    // 05 9절: `new_dev`는 항상, `issue`·`enhancement`는 9.2절 기준(APC-1~7)으로 판정한다.
    const impacts = [...(this.carried.get(ticket.id) ?? []), ...o.impacts];
    this.carried.delete(ticket.id);
    const mandatory = TICKET_TYPES_APPROVAL_MANDATORY.includes(cur.type);
    const git = this.o.gitCtx.git;
    const base = await specMergeBase(git, cwd, defaultBranch);
    const facts = base
      ? await collectSpecDiffFacts(git, cwd, base, 'HEAD')
      : { files: [], changedLines: 0, addedReqIds: [], removedReqIds: [] };
    const configured = String(eff.values['onConflict'] ?? 'ask') as 'ask' | 'pause' | 'auto';
    const autoDecided =
      !mandatory &&
      base !== null &&
      effectiveOnConflict('spec_doc', configured, cur.origin === 'system') === 'auto' &&
      (await decisionsAddedSince(git, cwd, base));
    const judged = judgeSpecApproval({
      facts,
      impacts,
      autoDecided,
      alwaysApprove: cur.alwaysApproveSpec === 1,
    });
    // 반려 이력(`specRejected`)이 있으면 재작업 결과도 사람이 다시 본다(05 10.1절).
    const approvalRequired =
      mandatory ||
      judged.required ||
      (facts.files.length > 0 && cur.specRejected === 1) ||
      t.targets.some((x) => x.blobSha === null);
    const criteria = judged.criteria;
    this.apply(
      ticket.id,
      { type: 'review_done', approvalRequired, reviewsSkipped: o.skipped },
      undefined,
      (r, row) => {
        if (o.skipped) {
          this.core.systemComment(
            r,
            ticket.id,
            '문서 검토(충돌 검사·최적화)를 설정에 따라 생략했습니다.',
            'note',
          );
        }
        if (approvalRequired) {
          createSpecApprovalRequest(r, ticket, {
            commitSha: t.commitSha,
            targets: t.targets,
            ...(criteria.length > 0 ? { criteria } : {}),
          });
        } else {
          // T-ISS-07: 승인을 생략하면 근거를 `system` 코멘트로 남긴다(변경이 있었을 때만).
          if (!mandatory && facts.files.length > 0) {
            this.core.systemComment(
              r,
              ticket.id,
              `승인 생략: spec 변경(${facts.files.length}개 문서, ${facts.changedLines}줄)이 05 9.2절의 어느 기준(APC-1~7)에도 해당하지 않아 승인을 요청하지 않았습니다.`,
              'note',
            );
          }
          this.registerNext(r, row);
        }
      },
    );
  }
}
