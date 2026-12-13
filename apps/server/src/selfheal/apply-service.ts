import fs from 'node:fs';
import type { Grade } from '@devserver/shared';
import type { GitCli } from '../adapters/git/index.js';
import {
  appendAudit,
  appendTicketEvent,
  countSelfUpdates,
  finishSelfUpdate,
  getRunningSelfUpdate,
  deleteServerState,
  getServerState,
  getSetting,
  getSystemProject,
  getTicket,
  getTicketBranch,
  isFingerprintAutoApplyBlocked,
  lastAppliedAt,
  listAwaitingApplyEvaluation,
  listByApplyState,
  listJobsByState,
  createApproval,
  createComment,
  getComment,
  listApprovals,
  listComments,
  listSelfUpdates,
  setServerState,
  setSetting,
  startSelfUpdate,
  updateSelfUpdateStep,
  updateTicket,
  type RepoDeps,
} from '../db/repos/index.js';
import type { SelfUpdateRow } from '../db/repos/housekeeping.js';
import type { TicketRow } from '../db/repos/tickets.js';
import type { ApprovalRow } from '../db/repos/requests.js';
import type { EventBus } from '../events/bus.js';
import type { ModuleLogger } from '../logging/index.js';
import type { Masker } from '../config/secrets/index.js';
import type { NotifyInput } from '../notify/service.js';
import { gradeLabel, higherGrade } from './grade.js';
import { AA_IDS, protectedAreaOf } from './apply-judge.js';
import {
  AUTO_ROLLBACK_MAX_PER_DAY,
  collectApplyFacts,
  formatJudgement,
  judgeApply,
  type ApplyFacts,
  type ApplyJudgement,
  type CommandResult,
} from './apply-judge.js';
import type { SelfHealService } from './ticket-factory.js';
import type { HandleResult } from './types.js';
import { approvalDto } from '../workflows/dto.js';
import { svcError } from '../workflows/errors.js';
import { Outbox, type TicketCore } from '../workflows/ticket-core.js';
import { transitionApply, type ApplyEvent } from '../workflows/transitions/apply.js';
import {
  nextTag,
  readObserve,
  writeIdle,
  writeObserve,
  writeUpdateRequest,
  clearUpdateRequest,
} from '../update/request.js';
import {
  readOutage,
  readUpdateStatus,
  WAIT_IDLE_STEP,
  type UpdateStatus,
} from '../update/status.js';

// 21 7·8절: 운영 반영 판정·요청·진행 반영. 서버는 자신을 교체하지 않고, 요청 파일을 쓰고 updater의 status.json을 읽어
// `applyState`·코멘트·알림·감사 기록으로 옮긴다(AI 호출 없음).

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** 8.2절 4단계: 실행 중 작업이 비기를 기다리는 최대 시간 */
export const IDLE_WAIT_MAX_MS = 30 * 60_000;
/** 4단계 실패 뒤 재시도 간격과 횟수, 이후 승인 대기 */
export const WAIT_RETRY_DELAY_MS = HOUR;
export const WAIT_RETRY_MAX = 3;
/** 이 단계부터 `applying`(백업·전환·점검·관찰) */
const APPLYING_FROM_STEP = 5;

const KEY_WAIT = 'selfupdate.wait';
const KEY_RETRY = 'selfupdate.retry';
const KEY_OUTAGE = 'selfheal.outage.recorded';

export type UpdaterState = 'ok' | 'not_installed' | 'error';

/** AA-8: `M`에서 verify·test·build 명령을 돌린다(실행기는 주입, 시험은 가짜). */
export interface ApplyChecks {
  run(input: {
    projectDir: string;
    sha: string;
    commands: { verify: string; test: string; build: string };
  }): Promise<{
    verify: CommandResult;
    test: CommandResult;
    build: CommandResult;
  }>;
}

export interface ApplyDeps {
  repo: RepoDeps;
  bus: EventBus;
  core: TicketCore;
  masker: Masker;
  log: ModuleLogger;
  notify: { notify(input: NotifyInput): unknown };
  service: SelfHealService;
  dataRoot: string;
  git: GitCli;
  checks: ApplyChecks;
  /** 실행 중 버전(태그, commit). commit을 모르면 AA-3은 항상 불충족이다. */
  version: () => { tag: string; commit: string | null };
  updater: () => UpdaterState;
}

interface WaitState {
  id: string;
  since: number;
}
interface RetryState {
  [ticketId: string]: { count: number; notBefore: number };
}

const DIFF_MAX_FILES = 200;
const DIFF_MAX_PATCH = 200_000;

export interface ApplyDiffFile {
  path: string;
  oldPath: string | null;
  patch: string;
  linesAdded: number;
  linesDeleted: number;
  /** 보호 영역(21 7.2절)이면 영역 이름 */
  protectedArea: string | null;
}

export interface SelfUpdateDto {
  id: string;
  ticketId: string | null;
  ticketKey: string | null;
  fromCommitSha: string;
  toCommitSha: string;
  tagName: string | null;
  mode: string;
  step: number;
  result: string | null;
  failureSummary: string | null;
  hasMigration: boolean;
  waitRetryCount: number;
  requestedAt: number;
  switchedAt: number | null;
  endedAt: number | null;
}

export interface ApplyView {
  applyState: string;
  approval: ReturnType<typeof approvalDto> | null;
  fromCommitSha: string;
  toCommitSha: string;
  conditions: { id: string; passed: boolean; detail: string }[];
  commits: {
    sha: string;
    ticketKey: string | null;
    runId: string | null;
    linkSource: string | null;
    origin: 'server' | 'ai' | 'external';
    isMerge: boolean;
    onDefaultBranch: boolean;
    subject: string;
    committedAt: number;
    pushedAt: number | null;
    url: string | null;
  }[];
  hasMigration: boolean;
  protectedFiles: string[];
  updater: UpdaterState;
  updates: SelfUpdateDto[];
}

export class ApplyService {
  private readonly evaluating = new Set<string>();
  private ticking = false;

  constructor(private readonly d: ApplyDeps) {}

  private now(): number {
    return this.d.repo.clock.now();
  }

  private setting<T>(key: string, dflt: T): T {
    return (getSetting<T>(this.d.repo, { scope: 'global' }, key) ?? dflt) as T;
  }

  // ---------------- 전이 보조 ----------------

  /** `applyState` 전이 1회. 허용되지 않으면 null(이미 다른 경로로 바뀐 경우 등). */
  private transition(
    ticketId: string,
    event: ApplyEvent,
    extra?: (r: RepoDeps, t: TicketRow) => void,
  ): TicketRow | null {
    const out = new Outbox();
    const row = this.d.core.tx((r) => {
      const t = getTicket(r, ticketId);
      if (!t) return null;
      const res = transitionApply(t.applyState, event);
      if (!res.ok) return null;
      const next = updateTicket(r, t.id, { applyState: res.next });
      appendTicketEvent(r, {
        ticketId: t.id,
        kind: 'apply',
        actor: res.actor,
        event: res.ruleId,
        fromValue: res.from,
        toValue: res.next,
        userId: null,
      });
      extra?.(r, next);
      out.push({
        type: 'ticket.updated',
        projectId: t.projectId,
        ticketId: t.id,
        data: { applyState: res.next },
      });
      return next;
    });
    this.d.core.flush(out);
    return row;
  }

  private comment(
    r: RepoDeps,
    ticketId: string,
    body: string,
    kind: 'progress' | 'note' | 'error' = 'progress',
    meta?: unknown,
  ): void {
    this.d.core.systemComment(r, ticketId, this.d.masker.maskSafe(body), kind, meta);
  }

  private audit(
    r: RepoDeps,
    action: string,
    t: TicketRow,
    after: unknown,
    result: 'success' | 'failure' = 'success',
  ): void {
    appendAudit(r, {
      actorType: 'system',
      actorId: null,
      action,
      targetType: 'ticket',
      targetId: t.id,
      projectId: t.projectId,
      after,
      result,
    });
  }

  // ---------------- 판정 (21 7절) ----------------

  /** 티켓이 `done`이 된 뒤 반영 여부를 판정한다. 이미 판정했거나 대상이 아니면 아무것도 하지 않는다. */
  async evaluate(ticketId: string): Promise<'auto' | 'approval' | 'skipped'> {
    if (this.evaluating.has(ticketId)) return 'skipped';
    this.evaluating.add(ticketId);
    try {
      return await this.evaluateInner(ticketId);
    } finally {
      this.evaluating.delete(ticketId);
    }
  }

  private async evaluateInner(ticketId: string): Promise<'auto' | 'approval' | 'skipped'> {
    const t0 = getTicket(this.d.repo, ticketId);
    if (!t0) return 'skipped';
    const started = this.transition(ticketId, {
      type: 'evaluate_start',
      ticket: {
        type: t0.type,
        origin: t0.origin,
        status: t0.status,
        resolution: t0.resolution,
      },
    });
    if (!started) return 'skipped';

    const project = getSystemProject(this.d.repo);
    const branch = getTicketBranch(this.d.repo, ticketId);
    const m = branch?.mergeCommitSha ?? null;
    const running = this.d.version().commit;
    const cwd = project?.folderPath ?? '';

    let judgement: ApplyJudgement;
    let c = running ?? '';
    try {
      if (!project || !m) throw new Error('시스템 프로젝트 또는 머지 commit을 찾을 수 없습니다.');
      if (c === '') {
        // 실행 중 commit을 모르면 `M`의 첫 번째 부모를 기준으로 삼되 AA-3은 불충족으로 둔다.
        c = (
          await this.d.git.run(cwd, ['rev-parse', `${m}^1`], { allowFailure: true })
        ).stdout.trim();
      }
      const git = await collectApplyFacts(this.d.git, cwd, c, m);
      const eff = this.commandsOf();
      const checks = await this.d.checks.run({ projectDir: cwd, sha: m, commands: eff });
      const facts = this.buildFacts(started, {
        firstParentIsRunning: running !== null && git.firstParentIsRunning,
        files: git.files,
        testTamper: git.testTamper,
        ...checks,
      });
      judgement = judgeApply(facts);
    } catch (err) {
      this.d.log.error('apply.evaluate_failed', '반영 판정 중 오류', { err, ticketId });
      // 판정할 수 없으면 승인 쪽(안전)으로 보낸다.
      judgement = {
        auto: false,
        conditions: [],
        failed: ['AA-8'],
        protectedFiles: [],
        hasMigration: false,
        size: { sourceFiles: 0, sourceLines: 0, testLines: 0 },
      };
    }

    if (judgement.auto) {
      this.d.core.tx((r) => {
        this.comment(r, ticketId, formatJudgement(judgement), 'progress', {
          event: 'apply_judgement',
          from: c,
          to: m,
          auto: true,
        });
      });
      this.transition(ticketId, { type: 'auto_pass' });
      return 'auto';
    }

    this.transition(ticketId, { type: 'need_approval' }, (r, t) => {
      const cm = createComment(r, {
        ticketId,
        author: 'system',
        kind: 'approval_request',
        body: this.d.masker.maskSafe(
          `${formatJudgement(judgement)}\n\n반영 대상: \`${(m ?? '').slice(0, 12)}\` (실행 중 \`${c.slice(0, 12)}\`)`,
        ),
        source: 'server',
        meta: {
          event: 'apply_judgement',
          failed: judgement.failed,
          protectedFiles: judgement.protectedFiles,
          hasMigration: judgement.hasMigration,
        },
      }).comment;
      if (m) {
        createApproval(r, {
          ticketId,
          kind: 'apply',
          requestCommentId: cm.id,
          commitSha: m,
          baseCommitSha: c === '' ? m : c,
          criteria: judgement.failed,
        });
      }
      this.audit(r, 'selfheal.apply_evaluate', t, { auto: false, failed: judgement.failed });
    });
    this.d.notify.notify({
      event: 'approval_request',
      projectId: t0.projectId,
      ticketId,
      title: this.d.masker.maskSafe(
        `[${gradeLabel((t0.grade ?? 'low') as Grade)}] ${t0.key} 운영 반영 승인 요청 — 불충족 ${judgement.failed.join(', ') || '판정 불가'}`,
      ),
      dedupeKey: `apply-approval:${ticketId}:${m ?? ''}`,
    });
    return 'approval';
  }

  private commandsOf(): { verify: string; test: string; build: string } {
    const project = getSystemProject(this.d.repo);
    const get = (k: string): string => {
      if (!project) return '';
      const v = getSetting<string>(this.d.repo, { scope: 'project', projectId: project.id }, k);
      return typeof v === 'string' ? v.trim() : '';
    };
    return { verify: get('verifyCommand'), test: get('testCommand'), build: get('buildCommand') };
  }

  private buildFacts(
    t: TicketRow,
    g: {
      firstParentIsRunning: boolean;
      files: ApplyFacts['files'];
      testTamper: string[];
      verify: CommandResult;
      test: CommandResult;
      build: CommandResult;
    },
  ): ApplyFacts {
    const now = this.now();
    const applied = t.fingerprint ? lastAppliedAt(this.d.repo, t.id) : null;
    return {
      serverGrade: t.serverGrade,
      grade: t.grade,
      fixGeneration: t.fixGeneration,
      recurredWithin24h: applied !== null && now - applied < DAY && t.fixGeneration > 0,
      fingerprintBlocked: t.fingerprint
        ? t.autoApplyBlocked === 1 || isFingerprintAutoApplyBlocked(this.d.repo, t.fingerprint)
        : t.autoApplyBlocked === 1,
      autoApplyEnabled: this.setting('selfHeal.autoApply', true),
      updaterOk: this.d.updater() === 'ok',
      autoApplied1h: countSelfUpdates(this.d.repo, now - HOUR, { mode: 'auto' }),
      autoApplied24h: countSelfUpdates(this.d.repo, now - DAY, { mode: 'auto' }),
      rollbacks24h: countSelfUpdates(this.d.repo, now - DAY, { result: 'rolled_back' }),
      firstParentIsRunning: g.firstParentIsRunning,
      files: g.files,
      testTamper: g.testTamper,
      verify: g.verify,
      test: g.test,
      build: g.build,
    };
  }

  // ---------------- 요청·진행 ----------------

  /** 진행 중인 반영(없으면 null) */
  current(): SelfUpdateRow | null {
    return getRunningSelfUpdate(this.d.repo) ?? null;
  }

  /** `queued` 중 가장 오래된 티켓 하나를 업데이트 요청으로 내보낸다(동시 1개). */
  private async startNext(): Promise<void> {
    if (this.current()) return;
    const now = this.now();
    const retry = getServerState<RetryState>(this.d.repo, KEY_RETRY)?.value ?? {};
    const queued = listByApplyState(this.d.repo, ['queued']).filter(
      (t) => (retry[t.id]?.notBefore ?? 0) <= now,
    );
    const t = queued[0];
    if (!t) return;

    const auto = !this.hasApproved(t);
    if (auto && !this.setting('selfHeal.autoApply', true)) {
      // 8.5절: autoApply=false면 적용 전(queued) 항목은 즉시 승인 대기
      this.toApprovalWaiting(t, 'selfHeal.autoApply가 꺼져 있어 승인 대기로 바꿨습니다.');
      return;
    }
    if (this.d.updater() !== 'ok') {
      this.failQueued(
        t,
        '업데이트 프로세스가 설치되어 있지 않거나 비정상입니다. docs/migration.md의 수동 업데이트를 따르세요.',
      );
      return;
    }
    const branch = getTicketBranch(this.d.repo, t.id);
    const m = branch?.mergeCommitSha;
    const base = this.d.version().commit;
    if (!m || !base) {
      this.failQueued(t, '반영 대상 또는 실행 중 commit을 알 수 없습니다.');
      return;
    }
    const approval = this.latestApplyApproval(t.id);
    const row = startSelfUpdate(this.d.repo, {
      id: this.d.repo.ids.next(),
      ticketId: t.id,
      fromCommitSha: base,
      toCommitSha: m,
      mode: auto ? 'auto' : 'approved',
      ...(approval ? { approvalId: approval.id } : {}),
    });
    try {
      await this.writeRequest(row, t, approval?.decidedBy ?? null);
    } catch (err) {
      this.d.log.error('apply.request_failed', '업데이트 요청을 쓰지 못했습니다.', { err });
      finishSelfUpdate(this.d.repo, row.id, {
        result: 'failed',
        failureSummary: '요청 파일 쓰기 실패',
      });
      this.failQueued(t, '업데이트 요청 파일을 쓰지 못했습니다.');
    }
  }

  private latestApplyApproval(ticketId: string): ApprovalRow | undefined {
    return listApprovals(this.d.repo, ticketId, 'apply')[0];
  }

  private hasApproved(t: TicketRow): boolean {
    return this.latestApplyApproval(t.id)?.state === 'approved';
  }

  private async writeRequest(
    row: SelfUpdateRow,
    t: TicketRow,
    approver: string | null,
  ): Promise<void> {
    const project = getSystemProject(this.d.repo);
    const existing = project
      ? (
          await this.d.git.run(project.folderPath, ['tag', '--list', 'devserver-v*'], {
            allowFailure: true,
          })
        ).stdout
          .split('\n')
          .map((s) => s.trim())
          .filter(Boolean)
      : [];
    const tag = nextTag(this.d.version().tag, existing);
    const hasMigration = this.migrationOf(t);
    updateSelfUpdateStep(this.d.repo, row.id, { tagName: tag, hasMigration: hasMigration ? 1 : 0 });
    writeUpdateRequest(this.d.dataRoot, {
      version: 1,
      requestId: row.id,
      from: row.fromCommitSha,
      to: row.toCommitSha,
      tag,
      mode: row.mode,
      approver: row.mode === 'auto' ? null : approver,
      ticketId: t.id,
      hasMigration,
      requestedAt: row.requestedAt,
    });
    this.d.core.tx((r) =>
      this.comment(
        r,
        t.id,
        `업데이트 요청을 보냈습니다: ${tag} (${row.mode === 'auto' ? '자동' : '승인'}).`,
        'progress',
        {
          event: 'apply_requested',
          tag,
        },
      ),
    );
  }

  /** 승인 요청 코멘트에 담은 판정 사실로 마이그레이션 유무를 안다. */
  private migrationOf(t: TicketRow): boolean {
    const ap = this.latestApplyApproval(t.id);
    if (!ap) return false;
    const meta = getComment(this.d.repo, ap.requestCommentId)?.metaJson;
    if (!meta) return false;
    try {
      return (JSON.parse(meta) as { hasMigration?: boolean }).hasMigration === true;
    } catch {
      return false;
    }
  }

  private toApprovalWaiting(t: TicketRow, why: string): void {
    this.transition(t.id, { type: 'auto_apply_disabled' }, (r, next) => {
      this.comment(r, t.id, why, 'note', { event: 'apply_to_approval' });
      const m = getTicketBranch(r, t.id)?.mergeCommitSha;
      const base = this.d.version().commit;
      if (m) {
        const cm = createComment(r, {
          ticketId: t.id,
          author: 'system',
          kind: 'approval_request',
          body: this.d.masker.maskSafe(`운영 반영 승인이 필요합니다. ${why}`),
          source: 'server',
          meta: { event: 'apply_judgement', failed: ['AA-2'] },
        }).comment;
        createApproval(r, {
          ticketId: t.id,
          kind: 'apply',
          requestCommentId: cm.id,
          commitSha: m,
          baseCommitSha: base ?? m,
          criteria: ['AA-2'],
        });
      }
      this.audit(r, 'selfheal.apply_evaluate', next, { auto: false, failed: ['AA-2'] });
    });
  }

  private failQueued(t: TicketRow, why: string): void {
    this.transition(t.id, { type: 'prepare_failed' }, (r, next) => {
      this.comment(r, t.id, `운영 반영을 시작하지 못했습니다: ${why}`, 'error', {
        event: 'apply_failed',
      });
      this.audit(r, 'selfheal.apply', next, { result: 'failed', why }, 'failure');
    });
  }

  // ---------------- 주기 처리 ----------------

  /** 5초 안팎 주기로 호출한다. 겹쳐 호출되면 건너뛴다. */
  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      for (const t of listAwaitingApplyEvaluation(this.d.repo)) await this.evaluate(t.id);
      this.syncStatus();
      await this.startNext();
      this.recordOutage();
    } catch (err) {
      this.d.log.error('apply.tick_failed', '반영 처리 중 오류', { err });
    } finally {
      this.ticking = false;
    }
  }

  /** 기동 때 한 번: `status.json`이 남긴 결과를 반영한다(DB를 복원했어도 결과가 남는다, 8.3절). */
  recoverOnBoot(): void {
    try {
      this.syncStatus();
      this.recordOutage();
    } catch (err) {
      this.d.log.error('apply.recover_failed', '반영 복구 중 오류', { err });
    }
  }

  private syncStatus(): void {
    const cur = this.current();
    if (!cur) return;
    const st = readUpdateStatus(this.d.dataRoot);
    if (!st || st.requestId !== cur.id) return;
    const t = cur.ticketId ? getTicket(this.d.repo, cur.ticketId) : undefined;
    if (!t) {
      finishSelfUpdate(this.d.repo, cur.id, { result: 'failed', failureSummary: '티켓 없음' });
      return;
    }

    updateSelfUpdateStep(this.d.repo, cur.id, {
      step: st.step,
      waitRetryCount: st.waitRetryCount,
      ...(st.previousReleasePath ? { previousReleasePath: st.previousReleasePath } : {}),
      ...(st.backupPath ? { backupPath: st.backupPath } : {}),
      ...(st.switchedAt !== null ? { switchedAt: st.switchedAt } : {}),
      hasMigration: st.hasMigration ? 1 : 0,
    });

    if (st.phase === 'running') {
      if (st.step >= APPLYING_FROM_STEP && t.applyState === 'queued') {
        this.transition(t.id, { type: 'start' });
      }
      this.coordinateDispatch(cur, st);
      return;
    }
    this.finalize(cur, st, t);
  }

  /** 8.2절 4·8단계: 배정 일시정지, 실행 중 작업이 0이 되면 `idle.json`, 30분이 지나면 포기, 복귀. */
  private coordinateDispatch(cur: SelfUpdateRow, st: UpdateStatus): void {
    const paused = this.dispatchPaused();
    // 4단계 대기에 실패해 1시간 뒤 다시 시도하는 동안(updater가 단계를 3으로 되돌림)에는 배정을 돌려 주고 대기 기록을 지운다.
    if (st.step < WAIT_IDLE_STEP) {
      if (getServerState<WaitState>(this.d.repo, KEY_WAIT)?.value) {
        deleteServerState(this.d.repo, KEY_WAIT);
        this.resumeDispatchIfOurs(cur);
      }
      return;
    }
    if (st.step === WAIT_IDLE_STEP) {
      const wait = getServerState<WaitState>(this.d.repo, KEY_WAIT)?.value;
      if (!wait || wait.id !== cur.id) {
        if (!paused) {
          this.setDispatchPaused(true);
        } else {
          updateSelfUpdateStep(this.d.repo, cur.id, { dispatchWasPaused: 1 });
        }
        setServerState(this.d.repo, KEY_WAIT, {
          id: cur.id,
          since: this.now(),
        } satisfies WaitState);
        return;
      }
      const running = listJobsByState(this.d.repo, 'running').length;
      if (running === 0) {
        writeIdle(this.d.dataRoot, { version: 1, requestId: cur.id, idle: true, at: this.now() });
      } else if (this.now() - wait.since >= IDLE_WAIT_MAX_MS) {
        writeIdle(this.d.dataRoot, { version: 1, requestId: cur.id, idle: false, at: this.now() });
        this.resumeDispatchIfOurs(cur);
      }
      return;
    }
    // 마이그레이션이 있으면 9단계(관찰) 뒤에 복귀한다.
    const resumeAt = st.hasMigration ? 10 : 8;
    if (st.step >= resumeAt && st.step > WAIT_IDLE_STEP) this.resumeDispatchIfOurs(cur);
  }

  private dispatchPaused(): boolean {
    const v = getServerState<{ on?: boolean }>(this.d.repo, 'dispatch_paused')?.value;
    return v?.on === true;
  }

  private setDispatchPaused(on: boolean): void {
    setServerState(this.d.repo, 'dispatch_paused', { on });
  }

  /** 관리자가 미리 멈춰 둔 경우(`dispatchWasPaused`)는 유지한다. */
  private resumeDispatchIfOurs(cur: SelfUpdateRow): void {
    const fresh = getRunningSelfUpdate(this.d.repo) ?? cur;
    if (fresh.dispatchWasPaused === 1) return;
    if (this.dispatchPaused()) this.setDispatchPaused(false);
  }

  private finalize(cur: SelfUpdateRow, st: UpdateStatus, t: TicketRow): void {
    const result = st.result ?? 'failed';
    const summary = st.failureSummary ?? null;
    // 전환 전 상태라면 먼저 `applying`을 거친다(전이표가 `queued`→`applied`를 허용하지 않음).
    const ensureApplying = (): void => {
      if (getTicket(this.d.repo, t.id)?.applyState === 'queued')
        this.transition(t.id, { type: 'start' });
    };
    // 배정 복귀(실패·롤백은 항상, 성공은 마이그레이션 뒤)
    finishSelfUpdate(this.d.repo, cur.id, { result, failureSummary: summary });
    this.resumeDispatchIfOurs({ ...cur, dispatchWasPaused: cur.dispatchWasPaused });
    clearUpdateRequest(this.d.dataRoot);

    const from = st.fromVersion ?? cur.fromCommitSha.slice(0, 8);
    const to = st.toVersion ?? cur.tagName ?? cur.toCommitSha.slice(0, 8);
    switch (result) {
      case 'applied': {
        ensureApplying();
        this.transition(t.id, { type: 'applied' }, (r, next) => {
          this.comment(
            r,
            t.id,
            `${cur.mode === 'auto' ? '자동' : '승인'} 반영 완료: ${to} (이전 ${from}). 빌드·시험 기동·상태 점검·10분 관찰 통과.`,
            'progress',
            { event: 'apply_applied', tag: cur.tagName },
          );
          this.audit(r, 'selfheal.apply', next, { tag: cur.tagName, mode: cur.mode });
        });
        this.supersedeOthers(cur, t);
        this.d.notify.notify({
          event: 'apply_result',
          projectId: t.projectId,
          ticketId: t.id,
          title: this.d.masker.maskSafe(`운영 반영 완료: ${to}`),
          dedupeKey: `apply:${cur.id}:applied`,
        });
        break;
      }
      case 'rolled_back': {
        ensureApplying();
        this.transition(t.id, { type: 'rolled_back' }, (r, next) => {
          const raised: Grade = higherGrade((next.grade ?? 'low') as Grade, 'high');
          updateTicket(r, t.id, { grade: raised, autoApplyBlocked: 1 });
          this.comment(
            r,
            t.id,
            `자동 롤백: ${summary ?? '상태 점검 실패'}. ${from}로 복귀했습니다. 등급을 "${gradeLabel(raised)}" 이상으로 올리고 이 지문의 자동 반영을 막습니다.`,
            'error',
            { event: 'apply_rolled_back' },
          );
          this.audit(r, 'selfheal.rollback', next, { tag: cur.tagName, summary }, 'failure');
        });
        this.d.notify.notify({
          event: 'apply_result',
          projectId: t.projectId,
          ticketId: t.id,
          title: this.d.masker.maskSafe(
            `운영 반영 롤백: ${t.key} — ${summary ?? '상태 점검 실패'}`,
          ),
          dedupeKey: `apply:${cur.id}:rolled_back`,
          severity: 'high',
        } as NotifyInput);
        this.maybeDisableAutoApply();
        break;
      }
      case 'returned': {
        this.handleReturned(cur, t, summary);
        break;
      }
      default: {
        const wasQueued = getTicket(this.d.repo, t.id)?.applyState === 'queued';
        this.transition(
          t.id,
          wasQueued ? { type: 'prepare_failed' } : { type: 'apply_failed' },
          (r, next) => {
            this.comment(r, t.id, `운영 반영 실패: ${summary ?? '원인 미상'}`, 'error', {
              event: 'apply_failed',
            });
            this.audit(r, 'selfheal.apply', next, { result: 'failed', summary }, 'failure');
          },
        );
        this.d.notify.notify({
          event: 'apply_result',
          projectId: t.projectId,
          ticketId: t.id,
          title: this.d.masker.maskSafe(`운영 반영 실패: ${t.key} — ${summary ?? '원인 미상'}`),
          dedupeKey: `apply:${cur.id}:failed`,
        });
      }
    }
  }

  /** 전환 전에 돌려보낸 경우: 1시간 뒤 재시도(최대 3회), 이후 승인 대기 */
  private handleReturned(cur: SelfUpdateRow, t: TicketRow, summary: string | null): void {
    const retry = { ...(getServerState<RetryState>(this.d.repo, KEY_RETRY)?.value ?? {}) };
    const n = (retry[t.id]?.count ?? 0) + 1;
    if (n > WAIT_RETRY_MAX) {
      delete retry[t.id];
      setServerState(this.d.repo, KEY_RETRY, retry);
      this.toApprovalWaiting(
        t,
        '작업이 끝나기를 기다렸지만 반복해서 실패해 승인 대기로 바꿨습니다.',
      );
      return;
    }
    retry[t.id] = { count: n, notBefore: this.now() + WAIT_RETRY_DELAY_MS };
    setServerState(this.d.repo, KEY_RETRY, retry);
    this.d.core.tx((r) =>
      this.comment(
        r,
        t.id,
        `업데이트를 시작하지 못해 배정을 복귀했습니다(${summary ?? '실행 중 작업 대기 시간 초과'}). 1시간 뒤 다시 시도합니다(${n}/${WAIT_RETRY_MAX}).`,
        'note',
        { event: 'apply_returned', attempt: n },
      ),
    );
  }

  /** 반영된 `M`이 더 새로운 `M`(또는 같은 commit)을 포함하는 다른 티켓을 `superseded`/`applied`로 바꾼다(7.3절). */
  private supersedeOthers(cur: SelfUpdateRow, applied: TicketRow): void {
    const project = getSystemProject(this.d.repo);
    if (!project) return;
    const cwd = project.folderPath;
    const others = listByApplyState(this.d.repo, [
      'approval_waiting',
      'rejected',
      'failed',
      'rolled_back',
    ]);
    for (const o of others) {
      if (o.id === applied.id) continue;
      const m = getTicketBranch(this.d.repo, o.id)?.mergeCommitSha;
      if (!m) continue;
      void this.d.git
        .run(cwd, ['merge-base', '--is-ancestor', m, cur.toCommitSha], { allowFailure: true })
        .then((r) => {
          if (r.code !== 0) return;
          this.transition(o.id, { type: 'included', by: 'newer_apply' }, (rr) =>
            this.comment(
              rr,
              o.id,
              `${cur.tagName ?? cur.toCommitSha.slice(0, 8)} 반영에 이 수정이 포함되었습니다.`,
              'note',
              {
                event: 'apply_superseded',
              },
            ),
          );
        })
        .catch(() => undefined);
    }
  }

  /** 8.3절·6.2절: 24시간 안에 롤백 2회면 자동 반영을 끈다. */
  private maybeDisableAutoApply(): void {
    const n = countSelfUpdates(this.d.repo, this.now() - DAY, { result: 'rolled_back' });
    if (n < AUTO_ROLLBACK_MAX_PER_DAY) return;
    if (!this.setting('selfHeal.autoApply', true)) return;
    this.d.core.tx((r) => {
      setSetting(r, { scope: 'global' }, 'selfHeal.autoApply', false, null);
      appendAudit(r, {
        actorType: 'system',
        actorId: null,
        action: 'selfheal.autoapply_off',
        targetType: 'setting',
        targetId: 'selfHeal.autoApply',
        after: { rollbacks24h: n },
        result: 'success',
      });
    });
    this.d.notify.notify({
      event: 'apply_result',
      title: `24시간 안에 자동 반영이 ${n}번 롤백되어 selfHeal.autoApply를 껐습니다. 관리자가 재인증 후 다시 켜야 합니다.`,
      dedupeKey: `autoapply-off:${this.now()}`,
    });
  }

  // ---------------- 관찰(9단계) 알림 ----------------

  /** 감지 결과를 보고 관찰 중이면 updater가 읽을 `observe.json`에 사실을 남긴다. */
  observeIncident(res: HandleResult): void {
    try {
      if (res.outcome === 'excluded') return;
      const cur = this.current();
      if (!cur) return;
      const st = readUpdateStatus(this.d.dataRoot);
      if (!st || st.requestId !== cur.id || st.phase !== 'running' || st.step < 9) return;
      const t = cur.ticketId ? getTicket(this.d.repo, cur.ticketId) : undefined;
      const events: NonNullable<ReturnType<typeof readObserve>>['events'] = [
        ...(readObserve(this.d.dataRoot)?.events ?? []),
      ];
      const at = this.now();
      if (t?.fingerprint && res.fingerprint === t.fingerprint) {
        events.push({
          kind: 'fingerprint_recurred',
          fingerprint: res.fingerprint,
          ticketKey: res.ticketKey,
          at,
        });
      }
      if (res.outcome === 'created' && res.severity === 'S1') {
        events.push({
          kind: 'urgent_incident',
          fingerprint: res.fingerprint,
          ticketKey: res.ticketKey,
          at,
        });
      }
      if (events.length > 0)
        writeObserve(this.d.dataRoot, {
          version: 1,
          requestId: cur.id,
          events: events.slice(-100),
        });
    } catch (err) {
      this.d.log.error('apply.observe_failed', '관찰 사실 기록 실패', { err });
    }
  }

  // ---------------- 중단 복구(9절) ----------------

  /** 감시가 남긴 `outage.json`이 끝났고 아직 기록하지 않았다면 DET-3 "긴급" 장애로 알린다. */
  private recordOutage(): void {
    const o = readOutage(this.d.dataRoot);
    if (!o || o.endedAt === null) return;
    const done = getServerState<{ startedAt: number }>(this.d.repo, KEY_OUTAGE)?.value;
    if (done?.startedAt === o.startedAt) return;
    setServerState(this.d.repo, KEY_OUTAGE, { startedAt: o.startedAt });
    const minutes = Math.max(1, Math.round((o.endedAt - o.startedAt) / 60_000));
    this.d.service.report({
      detector: 'DET-3',
      errorClass: 'ServerOutage',
      message: `서버가 약 ${minutes}분 동안 응답하지 않았습니다.${o.lastFatal ? ` 마지막 fatal: ${o.lastFatal}` : ''}`,
      source: 'boot',
      occurredAt: o.endedAt,
      detail: { startedAt: o.startedAt, endedAt: o.endedAt, runningVersion: o.runningVersion },
    });
  }

  // ---------------- 화면용 조회 (12 11.6절) ----------------

  /** `GET /tickets/{ticket}/apply`: 판정 근거·commit 목록·반영 이력 */
  async view(ticketId: string): Promise<ApplyView> {
    const t = getTicket(this.d.repo, ticketId);
    if (!t || !t.applyState) throw svcError('not_found', '운영 반영 대상 티켓이 아닙니다.');
    const approval = this.latestApplyApproval(t.id);
    const branch = getTicketBranch(this.d.repo, t.id);
    const to = approval?.commitSha ?? branch?.mergeCommitSha ?? '';
    const updates = listSelfUpdates(this.d.repo, { ticketId: t.id });
    const latest = updates[0];
    const from = approval?.baseCommitSha ?? latest?.fromCommitSha ?? '';
    const project = getSystemProject(this.d.repo);
    let commits: ApplyView['commits'] = [];
    let files: { path: string; status: string }[] = [];
    if (project && from && to) {
      commits = await this.commitsBetween(project.folderPath, from, to);
      files = await this.filesBetween(project.folderPath, from, to);
    }
    const judged = this.judgementOf(t.id);
    const failed = new Set<string>(
      approval?.criteriaJson ? (JSON.parse(approval.criteriaJson) as string[]) : [],
    );
    const conditions = AA_IDS.map((id) => {
      const parsed = judged.get(id);
      const pass = parsed ? parsed.pass : !failed.has(id);
      return { id, passed: pass, detail: parsed?.detail ?? '' };
    });
    const protectedFiles = files.filter((f) => protectedAreaOf(f.path) !== null).map((f) => f.path);
    return {
      applyState: t.applyState,
      approval: approval ? approvalDto(this.d.repo, approval) : null,
      fromCommitSha: from,
      toCommitSha: to,
      conditions,
      commits,
      hasMigration: latest ? latest.hasMigration === 1 : this.migrationOf(t),
      protectedFiles,
      updater: this.d.updater(),
      updates: updates.map((u) => this.updateDto(u, t.key)),
    };
  }

  /** `GET /tickets/{ticket}/apply/diff`: `C..M` 전체 diff */
  async diff(ticketId: string): Promise<{ files: ApplyDiffFile[]; truncated: boolean }> {
    const v = await this.view(ticketId);
    const project = getSystemProject(this.d.repo);
    if (!project || !v.fromCommitSha || !v.toCommitSha) {
      throw svcError('not_found', '비교할 commit이 없습니다.');
    }
    const cwd = project.folderPath;
    const list = await this.filesBetween(cwd, v.fromCommitSha, v.toCommitSha);
    const out: ApplyDiffFile[] = [];
    for (const f of list.slice(0, DIFF_MAX_FILES)) {
      const r = await this.d.git.run(
        cwd,
        ['diff', '--no-color', '--no-ext-diff', '-M', v.fromCommitSha, v.toCommitSha, '--', f.path],
        { allowFailure: true },
      );
      const patch = this.d.masker.maskSafe(r.stdout.slice(0, DIFF_MAX_PATCH));
      let added = 0;
      let deleted = 0;
      for (const l of patch.split('\n')) {
        if (l.startsWith('+') && !l.startsWith('+++')) added += 1;
        else if (l.startsWith('-') && !l.startsWith('---')) deleted += 1;
      }
      out.push({
        path: f.path,
        oldPath: null,
        patch,
        linesAdded: added,
        linesDeleted: deleted,
        protectedArea: protectedAreaOf(f.path),
      });
    }
    return { files: out, truncated: list.length > DIFF_MAX_FILES };
  }

  updateDto(u: SelfUpdateRow, ticketKey: string | null): SelfUpdateDto {
    return {
      id: u.id,
      ticketId: u.ticketId,
      ticketKey,
      fromCommitSha: u.fromCommitSha,
      toCommitSha: u.toCommitSha,
      tagName: u.tagName,
      mode: u.mode,
      step: u.step,
      result: u.result,
      failureSummary: u.failureSummary ? this.d.masker.maskSafe(u.failureSummary) : null,
      hasMigration: u.hasMigration === 1,
      waitRetryCount: u.waitRetryCount,
      requestedAt: u.requestedAt,
      switchedAt: u.switchedAt,
      endedAt: u.endedAt,
    };
  }

  /** 판정 코멘트(`- ✅ AA-1: 근거`)를 읽어 조건별 근거를 복원한다. 판정 값 자체는 저장되지 않는다. */
  private judgementOf(ticketId: string): Map<string, { pass: boolean; detail: string }> {
    const out = new Map<string, { pass: boolean; detail: string }>();
    const rows = listComments(this.d.repo, ticketId).filter((c) => {
      try {
        return (
          (JSON.parse(c.metaJson ?? 'null') as { event?: string } | null)?.event ===
          'apply_judgement'
        );
      } catch {
        return false;
      }
    });
    const last = rows.at(-1);
    if (!last) return out;
    for (const m of last.body.matchAll(/^- (✅|❌) (AA-[1-8]): (.*)$/gm)) {
      out.set(m[2] as string, { pass: m[1] === '✅', detail: m[3] as string });
    }
    return out;
  }

  private async commitsBetween(cwd: string, c: string, m: string): Promise<ApplyView['commits']> {
    const r = await this.d.git.run(
      cwd,
      ['log', '--no-color', '--format=%H%x1f%P%x1f%ct%x1f%s', `${c}..${m}`, `-n`, '200'],
      { allowFailure: true },
    );
    return r.stdout
      .split('\n')
      .filter((l) => l.includes('\x1f'))
      .map((l) => {
        const [sha = '', parents = '', ct = '0', ...subject] = l.split('\x1f');
        const subj = this.d.masker.maskSafe(subject.join('\x1f'));
        return {
          sha,
          ticketKey: /\[([A-Z][A-Z0-9]*-\d+)\]\s*$/.exec(subj)?.[1] ?? null,
          runId: null,
          linkSource: null,
          origin: 'server' as const,
          isMerge: parents.trim().split(/\s+/).filter(Boolean).length > 1,
          onDefaultBranch: true,
          subject: subj,
          committedAt: Number(ct) * 1000,
          pushedAt: null,
          url: null,
        };
      });
  }

  private async filesBetween(
    cwd: string,
    c: string,
    m: string,
  ): Promise<{ path: string; status: string }[]> {
    const r = await this.d.git.run(cwd, ['diff', '--name-status', '-M', '--no-color', '-z', c, m], {
      allowFailure: true,
    });
    const parts = r.stdout.split('\0').filter((x) => x !== '');
    const out: { path: string; status: string }[] = [];
    for (let i = 0; i < parts.length;) {
      const status = parts[i] as string;
      const renamed = status.startsWith('R') || status.startsWith('C');
      const file = parts[i + (renamed ? 2 : 1)];
      if (file) out.push({ path: file, status });
      i += renamed ? 3 : 2;
    }
    return out;
  }

  // ---------------- 상태 ----------------

  updaterState(installDir: string): UpdaterState {
    try {
      return fs.statSync(installDir).isDirectory() ? 'ok' : 'not_installed';
    } catch {
      return 'not_installed';
    }
  }

  assertReady(): void {
    if (this.d.updater() !== 'ok') {
      throw svcError(
        'updater_not_installed',
        '업데이트 프로세스가 설치되어 있지 않습니다. 15 8.1절의 수동 업데이트를 사용하세요.',
      );
    }
  }
}
