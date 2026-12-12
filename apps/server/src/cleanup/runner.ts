import { stat } from 'node:fs/promises';
import path from 'node:path';
import type { CleanupRunRow, CleanupItemRow } from '../db/repos/index.js';
import {
  addCleanupItem,
  addCleanupRunFreed,
  appendAudit,
  approveCleanupCandidate,
  createNotification,
  finishCleanupRun,
  getCleanupItem,
  getCleanupRun,
  getLatestScanRun,
  getRunningCleanupRun,
  getSetting,
  listCleanupRunItems,
  listCleanupRuns,
  markCleanupScanned,
  startCleanupRun,
  updateCleanupItem,
} from '../db/repos/index.js';
import { RootdUnavailableError } from '../adapters/host/rootd-client.js';
import { CleanupError } from './errors.js';
import { collectAllowlistTargets } from './allowlist.js';
import { evaluateTarget, NO_ROOTD_REASON, type ApprovedSnapshot } from './evaluate.js';
import { globalNumber, liveProjects } from './progress.js';
import { Protector } from './protect.js';
import { CleanupReserve, isDiskFullError } from './reserve.js';
import { deleteTarget } from './safe-delete.js';
import { describeRule, scanCandidates } from './scan.js';
import { GB, type CleanupDeps, type CleanupTarget } from './types.js';

// 20 2절·5절·8절: 정리 회차(시작·종료 조건, 1개씩 삭제하며 `D`를 다시 읽기), 후보 수집·승인, 미리보기, 확보 실패 알림.
// 정리 경로에서는 `claude`를 호출하지 않는다(원칙 3).

export const CHECK_INTERVAL_MS = 60_000;
export const RETRY_AFTER_MS = 30 * 60_000;
export const RETRY_AFTER_BLOCKED_MS = 10 * 60_000;
export const AUTO_SCAN_INTERVAL_MS = 6 * 3_600_000;
export const CANDIDATE_TTL_MS = 24 * 3_600_000;

export interface CleanupSettings {
  startGb: number;
  targetGb: number;
  autoDelete: boolean;
  assignGb: number;
}

export interface PreviewItem {
  rule: string;
  path: string;
  projectId: string | null;
  sizeBytes: number;
  willDelete: boolean;
  skipReason: string | null;
}

export interface ApproveRequestItem {
  id: string;
  sizeBytes: number;
  modifiedAt: number | null;
  inode: number | null;
}

const utcDate = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

export class CleanupRunner {
  readonly protector: Protector;
  readonly reserve: CleanupReserve;
  private current: { run: CleanupRunRow; done: Promise<void> } | null = null;
  private nextAutoAt = 0;
  private lastAutoScanAt = 0;
  private timer: { cancel(): void } | null = null;
  private unsub: (() => void) | null = null;
  private stopped = true;

  constructor(private readonly d: CleanupDeps) {
    this.protector = new Protector(d);
    this.reserve = new CleanupReserve(d.env.dataRoot, d.env.reserveBytes);
  }

  // ---------- 설정·측정 ----------

  settings(): CleanupSettings {
    const { repo } = this.d;
    const auto = getSetting(repo, { scope: 'global' }, 'cleanup.autoDelete');
    return {
      startGb: globalNumber(repo, 'cleanup.startGb', 15),
      targetGb: globalNumber(repo, 'cleanup.targetGb', 20),
      autoDelete: typeof auto === 'boolean' ? auto : true,
      assignGb: globalNumber(repo, 'resources.disk.assignGb', 5),
    };
  }

  private diskPaths(): string[] {
    return [this.d.env.dataRoot, ...liveProjects(this.d.repo).map((p) => p.folderPath)];
  }

  /** `D`: `dataRoot`와 프로젝트 폴더의 파일시스템 중 가장 작은 여유(십진 GB). 읽지 못하면 null */
  async freeGb(): Promise<number | null> {
    let min: number | null = null;
    for (const p of this.diskPaths()) {
      try {
        const g = (await this.d.disk.freeBytes(p)) / GB;
        if (min === null || g < min) min = g;
      } catch {
        /* 한 곳을 못 읽어도 나머지로 판단 */
      }
    }
    return min;
  }

  /** 여유가 `below` GB 미만인 파일시스템의 장치 번호들 */
  private async lowDevices(below: number): Promise<Set<number>> {
    const devs = new Set<number>();
    for (const p of this.diskPaths()) {
      try {
        if ((await this.d.disk.freeBytes(p)) / GB < below) devs.add((await stat(p)).dev);
      } catch {
        /* 건너뜀 */
      }
    }
    return devs;
  }

  private async onLowDevice(t: CleanupTarget, devs: Set<number>): Promise<boolean> {
    if (t.needsRootd || devs.size === 0) return true;
    // 항목이 없으면 가장 가까운 상위 폴더의 장치를 본다(루트는 항상 있다)
    for (let p = t.path; ; p = path.dirname(p)) {
      try {
        return devs.has((await stat(p)).dev);
      } catch {
        /* 상위로 */
      }
    }
  }

  // ---------- 기록 ----------

  /** DB 기록. ENOSPC면 예약 파일을 지워 공간을 만들고 한 번 더 시도한다(ERR-CLN-8). */
  private rec = async <T>(fn: () => T): Promise<T> => {
    try {
      return fn();
    } catch (e) {
      if (!isDiskFullError(e)) throw e;
      if (await this.reserve.release()) {
        this.d.log.error('cleanup.reserve_released', '디스크가 가득 차 예약 파일을 지웠습니다.');
        return fn();
      }
      throw e;
    }
  };

  private publish(run: CleanupRunRow, extra: object = {}): void {
    this.d.bus.publish({ type: 'cleanup.updated', data: { runId: run.id, ...extra } });
  }

  // ---------- 스케줄 ----------

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.unsub = this.d.bus.subscribe((e) => {
      if (e.type === 'resource.disk_low') void this.tick();
    });
    const loop = (): void => {
      if (this.stopped) return;
      void this.tick().finally(() => {
        if (!this.stopped) this.timer = this.d.clock.setTimer(loop, CHECK_INTERVAL_MS);
      });
    };
    loop();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.timer?.cancel();
    this.unsub?.();
    this.timer = null;
    this.unsub = null;
    await this.current?.done.catch(() => undefined);
  }

  /** 회차가 끝날 때까지 기다린다(시험·종료용) */
  async waitIdle(): Promise<void> {
    while (this.current) await this.current.done.catch(() => undefined);
  }

  /** 자동 시작 판정: `D < startGb`이고 다음 자동 회차 시각이 지났으면 시작한다. */
  async tick(): Promise<CleanupRunRow | null> {
    if (this.current) return null;
    const s = this.settings();
    const free = await this.freeGb();
    if (free === null || free >= s.startGb) return null;
    if (this.d.clock.now() < this.nextAutoAt) return null;
    try {
      return await this.startRun('auto');
    } catch {
      return null;
    }
  }

  // ---------- 회차 ----------

  async startRun(
    kind: 'auto' | 'manual',
    opts: {
      approvedItems?: { item: CleanupItemRow; approved: ApprovedSnapshot }[];
      actorId?: string;
      ip?: string;
    } = {},
  ): Promise<CleanupRunRow> {
    if (this.current || getRunningCleanupRun(this.d.repo)) {
      throw new CleanupError('cleanup_running', '정리가 이미 진행 중입니다.');
    }
    const s = this.settings();
    const free = (await this.freeGb()) ?? 0;
    let run: CleanupRunRow;
    try {
      run = startCleanupRun(this.d.repo, {
        triggerKind: kind,
        autoDelete: opts.approvedItems ? true : s.autoDelete,
        startFreeGb: free,
        targetGb: s.targetGb,
      });
    } catch {
      throw new CleanupError('cleanup_running', '정리가 이미 진행 중입니다.');
    }
    appendAudit(this.d.repo, {
      actorType: opts.actorId ? 'admin' : 'system',
      actorId: opts.actorId ?? null,
      action: 'cleanup.run',
      targetType: 'cleanup_run',
      targetId: run.id,
      after: { phase: 'start', kind, startFreeGb: free, approved: opts.approvedItems?.length ?? 0 },
      result: 'success',
      ip: opts.ip ?? null,
    });
    this.publish(run, { state: 'started' });
    const done = (
      opts.approvedItems
        ? this.executeApproved(run, opts.approvedItems, opts.actorId ?? null, opts.ip ?? null)
        : this.execute(run, kind, s)
    )
      .catch((e) => {
        this.d.log.error('cleanup.run_failed', '정리 회차 처리 중 오류', { err: e, runId: run.id });
        finishCleanupRun(this.d.repo, run.id, { result: 'interrupted' });
      })
      .finally(() => {
        this.current = null;
      });
    this.current = { run, done };
    return run;
  }

  private async execute(
    run: CleanupRunRow,
    kind: 'auto' | 'manual',
    s: CleanupSettings,
  ): Promise<void> {
    let freed = 0;
    const threshold = kind === 'manual' ? s.targetGb : s.startGb;
    if (s.autoDelete) {
      const devs = await this.lowDevices(Math.max(threshold, s.targetGb));
      const targets = await collectAllowlistTargets(this.d);
      for (const t of targets) {
        const now = await this.freeGb();
        if (now !== null && now >= s.targetGb) break;
        if (!(await this.onLowDevice(t, devs))) continue;
        const r = await deleteTarget(this.d, t, {
          runId: run.id,
          protector: this.protector,
          rec: this.rec,
        });
        if (r.freedBytes > 0) {
          freed += r.freedBytes;
          addCleanupRunFreed(this.d.repo, run.id, r.freedBytes);
        }
        this.publish(run, { itemId: r.itemId, state: r.state });
      }
    }
    // 후보 수집: 허용 목록을 모두 처리하고도 D < targetGb
    let d1 = await this.freeGb();
    const wantScan =
      d1 !== null &&
      d1 < s.targetGb &&
      (kind === 'manual' || this.d.clock.now() - this.lastAutoScanAt >= AUTO_SCAN_INTERVAL_MS);
    if (wantScan) {
      if (kind === 'auto') this.lastAutoScanAt = this.d.clock.now();
      const scan = await scanCandidates(this.d, this.protector);
      await this.rec(() => {
        for (const c of scan.items) {
          addCleanupItem(this.d.repo, {
            runId: run.id,
            rule: c.rule,
            path: c.path,
            state: 'candidate',
            sizeBytes: c.sizeBytes,
            modifiedAt: c.modifiedAt,
            inode: c.inode,
          });
        }
        markCleanupScanned(this.d.repo, run.id, scan.partial);
      });
      d1 = await this.freeGb();
    }
    await this.finish(run, s, d1, freed);
  }

  private async executeApproved(
    run: CleanupRunRow,
    approvedItems: { item: CleanupItemRow; approved: ApprovedSnapshot }[],
    actorId: string | null,
    ip: string | null,
  ): Promise<void> {
    const s = this.settings();
    let freed = 0;
    for (const { item, approved } of approvedItems) {
      const r = await deleteTarget(this.d, this.candidateTarget(item), {
        runId: run.id,
        protector: this.protector,
        rec: this.rec,
        item,
        approved,
        actorId,
        ip,
      });
      if (r.freedBytes > 0) {
        freed += r.freedBytes;
        addCleanupRunFreed(this.d.repo, run.id, r.freedBytes);
      }
      this.publish(run, { itemId: r.itemId, state: r.state });
    }
    await this.finish(run, s, await this.freeGb(), freed);
  }

  private async finish(
    run: CleanupRunRow,
    s: CleanupSettings,
    d1: number | null,
    freed: number,
  ): Promise<void> {
    const end = d1 ?? run.startFreeGb;
    const result: NonNullable<CleanupRunRow['result']> =
      end >= s.targetGb
        ? 'target_reached'
        : end >= s.startGb
          ? 'below_target'
          : end >= s.assignGb
            ? 'below_start'
            : 'blocked';
    finishCleanupRun(this.d.repo, run.id, { result, endFreeGb: end, freedBytes: undefined });
    if (end >= s.targetGb) await this.reserve.ensure().catch(() => false);
    const now = this.d.clock.now();
    if (result !== 'target_reached') {
      this.nextAutoAt = now + (end < s.assignGb ? RETRY_AFTER_BLOCKED_MS : RETRY_AFTER_MS);
    }
    appendAudit(this.d.repo, {
      actorType: 'system',
      action: 'cleanup.run',
      targetType: 'cleanup_run',
      targetId: run.id,
      after: {
        phase: 'end',
        result,
        endFreeGb: end,
        freedBytes: getCleanupRun(this.d.repo, run.id)!.freedBytes,
      },
      result: 'success',
    });
    this.notify(run, result, end, freed);
    this.publish(run, { state: 'ended', result });
  }

  /** 8.3절: 회차 종료 알림 */
  private notify(
    run: CleanupRunRow,
    result: NonNullable<CleanupRunRow['result']>,
    freeGb: number,
    freed: number,
  ): void {
    const day = utcDate(this.d.clock.now());
    const cands = listCleanupRunItems(this.d.repo, run.id, 'candidate');
    const total = cands.reduce((a, c) => a + c.sizeBytes, 0);
    const fmt = (b: number): string => `${Math.round((b / GB) * 10) / 10}GB`;
    if (result === 'target_reached' || result === 'below_target') {
      createNotification(this.d.repo, {
        event: 'cleanup_done',
        title: `디스크 정리 완료: 여유 ${Math.round(freeGb)}GB(${fmt(freed)} 확보)`,
        inApp: false,
        dedupeKey: `cleanup_done:${run.id}`,
      });
      return;
    }
    createNotification(this.d.repo, {
      event: 'action_required',
      title: `디스크 여유 ${Math.round(freeGb)}GB. ${fmt(freed)}를 정리했고 승인할 후보 ${cands.length}건(${fmt(total)})이 있습니다.`,
      dedupeKey: `system:disk:${day}`,
    });
    if (result === 'blocked') {
      createNotification(this.d.repo, {
        event: 'action_required',
        title: '디스크 부족으로 새 작업을 멈췄습니다.',
        dedupeKey: `system:disk_blocked:${day}`,
      });
    }
  }

  // ---------- 미리보기 ----------

  async preview(): Promise<{ computedAt: number; estimatedBytes: number; items: PreviewItem[] }> {
    const targets = await collectAllowlistTargets(this.d);
    const items: PreviewItem[] = [];
    let estimated = 0;
    for (const t of targets) {
      const ev = await evaluateTarget(this.d, this.protector, t);
      if (ev.ok) estimated += ev.sizeBytes;
      items.push({
        rule: t.rule,
        path: t.path,
        projectId: t.projectId,
        sizeBytes: ev.ok ? ev.sizeBytes : 0,
        willDelete: ev.ok,
        skipReason: ev.ok ? null : ev.reason,
      });
    }
    return { computedAt: this.d.clock.now(), estimatedBytes: estimated, items };
  }

  // ---------- 후보 승인 ----------

  /** 후보 항목을 삭제 대상으로 바꾼다(허용 목록 밖: 최소 경과 없음, 승인 스냅샷으로 대조). */
  candidateTarget(item: CleanupItemRow): CleanupTarget {
    const base = { rule: item.rule, path: item.path, projectId: item.projectId, minAgeMs: 0 };
    const d = this.d;
    if (
      item.rule === 'docker_image' ||
      item.rule === 'docker_volume' ||
      item.rule === 'snap_revision'
    ) {
      return {
        ...base,
        needsRootd: true,
        estimate: () => Promise.resolve(item.sizeBytes),
        tool: async () => {
          const parts = item.path.split(':');
          const cmd =
            item.rule === 'docker_image'
              ? ({ cmd: 'docker-rm-image', id: parts.slice(2).join(':') } as const)
              : item.rule === 'docker_volume'
                ? ({ cmd: 'docker-rm-volume', name: parts.slice(2).join(':') } as const)
                : ({ cmd: 'snap-remove', name: parts[1]!, revision: parts[2]! } as const);
          const r = await d.rootd.call(cmd);
          if (!r.ok) throw new Error(r.error ?? '도우미가 거부함');
          return { freedBytes: item.sizeBytes };
        },
      };
    }
    return base;
  }

  async approve(
    body: { runId: string; items: ApproveRequestItem[] },
    actor: { userId: string; ip: string | null },
  ): Promise<{ cleanupRunId: string; itemIds: string[] }> {
    const { repo, clock } = this.d;
    const audit = (result: 'success' | 'denied', after: object): void => {
      appendAudit(repo, {
        actorType: 'admin',
        actorId: actor.userId,
        action: 'cleanup.approve',
        targetType: 'cleanup_run',
        targetId: body.runId,
        after,
        result,
        ip: actor.ip,
      });
    };
    const fail = (
      code: string,
      message: string,
      details: { path: string; message: string }[],
    ): never => {
      audit('denied', { code, details });
      throw new CleanupError(code, message, details);
    };
    const run = getCleanupRun(repo, body.runId);
    if (!run) throw new CleanupError('not_found', '정리 회차를 찾을 수 없습니다.');
    if (this.current) throw new CleanupError('cleanup_running', '정리가 이미 진행 중입니다.');
    const latest = getLatestScanRun(repo);
    if (!run.scannedAt || latest?.id !== run.id || clock.now() - run.scannedAt > CANDIDATE_TTL_MS) {
      fail('candidate_expired', '후보가 만료되었습니다. 다시 스캔하세요.', []);
    }
    const checks: { item: CleanupItemRow; approved: ApprovedSnapshot }[] = [];
    const problems: { code: string; path: string; message: string }[] = [];
    for (const req of body.items) {
      const item = getCleanupItem(repo, req.id);
      if (!item || item.runId !== run.id) {
        problems.push({ code: 'not_found', path: req.id, message: '후보를 찾을 수 없습니다.' });
        continue;
      }
      if (item.state !== 'candidate') {
        problems.push({
          code: 'already_decided',
          path: item.path,
          message: '이미 처리된 항목입니다.',
        });
        continue;
      }
      if (!describeRule(item.rule).removable) {
        problems.push({
          code: 'not_removable',
          path: item.path,
          message: '서버가 지울 수 없는 항목입니다.',
        });
        continue;
      }
      const approved: ApprovedSnapshot = {
        sizeBytes: req.sizeBytes,
        modifiedAt: req.modifiedAt,
        inode: req.inode,
      };
      if (
        req.sizeBytes !== item.sizeBytes ||
        req.modifiedAt !== item.modifiedAt ||
        req.inode !== item.inode
      ) {
        problems.push({
          code: 'stale_target',
          path: item.path,
          message: '스캔 시점의 값과 다릅니다.',
        });
        continue;
      }
      const ev = await evaluateTarget(this.d, this.protector, this.candidateTarget(item), approved);
      if (!ev.ok) {
        const code = ev.protected ? 'protected_target' : 'stale_target';
        problems.push({
          code: ev.reason === NO_ROOTD_REASON ? 'not_removable' : code,
          path: item.path,
          message: ev.reason,
        });
        continue;
      }
      checks.push({ item, approved });
    }
    if (problems.length > 0) {
      fail(
        problems[0]!.code,
        '승인한 항목 중 삭제할 수 없는 항목이 있어 아무것도 지우지 않았습니다.',
        problems.map((p) => ({ path: p.path, message: p.message })),
      );
    }
    // 승인 표시를 먼저 남긴다(빠른 삭제와의 경합 방지). 회차를 시작하지 못하면 되돌린다.
    for (const c of checks) approveCleanupCandidate(repo, c.item.id, actor.userId);
    let started: CleanupRunRow;
    try {
      started = await this.startRun('manual', {
        approvedItems: checks,
        actorId: actor.userId,
        ...(actor.ip ? { ip: actor.ip } : {}),
      });
    } catch (e) {
      for (const c of checks) updateCleanupItem(repo, c.item.id, { state: 'candidate' });
      throw e;
    }
    audit('success', {
      items: checks.map((c) => ({ id: c.item.id, path: c.item.path })),
      cleanupRunId: started.id,
    });
    return { cleanupRunId: started.id, itemIds: checks.map((c) => c.item.id) };
  }

  // ---------- 조회 ----------

  currentRun(): CleanupRunRow | null {
    return this.current?.run ?? getRunningCleanupRun(this.d.repo) ?? null;
  }

  lastRun(): CleanupRunRow | null {
    return listCleanupRuns(this.d.repo, 1)[0] ?? null;
  }

  get nextAutoAtMs(): number | null {
    return this.nextAutoAt > 0 ? this.nextAutoAt : null;
  }

  async rootdStatus(): Promise<'ok' | 'not_installed' | 'error'> {
    try {
      return await this.d.rootd.status();
    } catch (e) {
      return e instanceof RootdUnavailableError ? 'not_installed' : 'error';
    }
  }
}
