import fs from 'node:fs';
import path from 'node:path';
import type { Clock, TimerHandle } from '../adapters/host/clock.js';
import type { GitBundler } from '../adapters/process/git-bundle.js';
import type { Sqlite } from '../db/client.js';
import type { RepoDeps } from '../db/repos/index.js';
import { getServerState, setServerState } from '../db/repos/server-state.js';
import { mkPrivateDir } from './files.js';
import { formatStamp, selectRemove } from './retention.js';
import {
  listSnapshots,
  mirrorSnapshot,
  pruneSnapshots,
  retentionFor,
  snapshotDb,
  snapshotTree,
  type SnapshotMeta,
} from './snapshot.js';
import { RETENTION, type BackupEntry, type BackupKind } from './types.js';

// 14 7.1절: DB는 6시간마다(UTC 0·6·12·18시), 첨부·빌드 산출물·git bundle은 매일 18:00 UTC.
// `backup.externalDir`가 있으면 만들 때마다 같은 내용을 복사한다. 마지막 결과는 `server_state.backup_last`에 남긴다.

export interface BackupProject {
  slug: string;
  path: string;
}

export interface BackupServiceDeps {
  repo: RepoDeps;
  sqlite: Sqlite;
  clock: Clock;
  dataRoot: string;
  /** `backup.dir`(기본 `<dataRoot>/backups`) */
  backupDir: () => string;
  /** `backup.externalDir`. 없으면 null */
  externalDir: () => string | null;
  serverVersion: string;
  migrationCount: () => number;
  projects: () => BackupProject[];
  bundler: GitBundler;
  log?: { warn(msg: string): void } | undefined;
}

export interface LastBackup {
  at: number;
  ok: boolean;
  sizeBytes: number;
  error?: string;
  externalOk?: boolean;
}

export const DB_SLOT_HOURS_UTC = [0, 6, 12, 18] as const;
export const DAILY_SLOT_HOUR_UTC = 18;

/** `now` 이후 첫 DB 백업 시각(epoch ms) */
export function nextSlot(now: number): number {
  const d = new Date(now);
  for (const h of DB_SLOT_HOURS_UTC) {
    const t = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), h);
    if (t > now) return t;
  }
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1, 0);
}

export class BackupService {
  private timer: TimerHandle | null = null;
  private running: Promise<LastBackup> | null = null;

  constructor(private readonly d: BackupServiceDeps) {}

  private meta(): SnapshotMeta {
    return { serverVersion: this.d.serverVersion, migrationCount: this.d.migrationCount() };
  }

  externalConfigured(): boolean {
    return this.d.externalDir() !== null;
  }

  last(): LastBackup | null {
    return getServerState<LastBackup>(this.d.repo, 'backup_last')?.value ?? null;
  }

  list(): BackupEntry[] {
    const root = this.d.backupDir();
    return (['db', 'attachments', 'artifacts'] as const)
      .flatMap((k) => listSnapshots(root, k))
      .sort((a, b) => b.createdAt - a.createdAt);
  }

  /** 슬롯 시각에 맞는 백업: DB는 항상, 18시 슬롯이면 매일 항목도. */
  async runSlot(now: number = this.d.clock.now()): Promise<LastBackup> {
    return this.run({ daily: new Date(now).getUTCHours() === DAILY_SLOT_HOUR_UTC });
  }

  /** "지금 백업"(DB + 매일 항목 전부) */
  runNow(): Promise<LastBackup> {
    return this.run({ daily: true });
  }

  private run(o: { daily: boolean }): Promise<LastBackup> {
    // 동시에 두 번 돌지 않는다. 진행 중이면 같은 결과를 기다린다.
    this.running ??= this.doRun(o).finally(() => {
      this.running = null;
    });
    return this.running;
  }

  private async doRun(o: { daily: boolean }): Promise<LastBackup> {
    const now = this.d.clock.now();
    const root = this.d.backupDir();
    const external = this.d.externalDir();
    let size = 0;
    let error: string | undefined;
    let externalOk: boolean | undefined = external ? true : undefined;
    const made: BackupEntry[] = [];
    mkPrivateDir(root);
    const step = async (fn: () => Promise<void> | void, label: string): Promise<void> => {
      try {
        await fn();
      } catch (e) {
        error ??= `${label}: ${(e as Error).message}`;
        this.d.log?.warn(`백업 실패(${label}): ${(e as Error).message}`);
      }
    };
    await step(async () => {
      const e = await snapshotDb(root, this.d.sqlite, now, this.meta());
      made.push(e);
      size += e.sizeBytes;
    }, 'DB');
    if (o.daily) {
      await step(() => {
        const e = snapshotTree(
          root,
          'attachments',
          path.join(this.d.dataRoot, 'attachments'),
          now,
          this.meta(),
        );
        made.push(e);
        size += e.sizeBytes;
      }, '첨부');
      await step(() => {
        const e = snapshotTree(
          root,
          'artifacts',
          path.join(this.d.dataRoot, 'artifacts'),
          now,
          this.meta(),
        );
        made.push(e);
        size += e.sizeBytes;
      }, '빌드 산출물');
      await step(() => this.bundles(root, now), 'git bundle');
    }
    for (const kind of ['db', 'attachments', 'artifacts'] as BackupKind[]) {
      await step(() => void pruneSnapshots(root, kind, retentionFor(kind)), '보관 정리');
    }
    if (external) {
      for (const e of made) {
        try {
          mirrorSnapshot(e, external);
        } catch (err) {
          externalOk = false;
          error ??= `외부 위치: ${(err as Error).message}`;
        }
      }
      for (const kind of ['db', 'attachments', 'artifacts'] as BackupKind[]) {
        await step(() => void pruneSnapshots(external, kind, retentionFor(kind)), '외부 보관 정리');
      }
    }
    const dbMade = made.some((m) => m.kind === 'db');
    const result: LastBackup = {
      at: now,
      ok: error === undefined && dbMade,
      sizeBytes: size,
      ...(error !== undefined ? { error } : {}),
      ...(externalOk !== undefined ? { externalOk } : {}),
    };
    setServerState(this.d.repo, 'backup_last', result);
    return result;
  }

  private async bundles(root: string, now: number): Promise<void> {
    const base = path.join(root, 'bundles');
    const failed: string[] = [];
    for (const p of this.d.projects()) {
      if (!/^[a-z0-9][a-z0-9-]*$/.test(p.slug) || !fs.existsSync(path.join(p.path, '.git')))
        continue;
      const dir = path.join(base, p.slug);
      mkPrivateDir(dir);
      const out = path.join(dir, `${formatStamp(now)}.bundle`);
      try {
        await this.d.bundler.create(p.path, out);
        fs.chmodSync(out, 0o600);
      } catch (e) {
        fs.rmSync(out, { force: true });
        failed.push(`${p.slug}: ${(e as Error).message}`);
        continue;
      }
      const names = fs
        .readdirSync(dir)
        .filter((n) => n.endsWith('.bundle'))
        .map((n) => n.slice(0, -'.bundle'.length));
      for (const n of selectRemove(names, RETENTION.bundles))
        fs.rmSync(path.join(dir, `${n}.bundle`), { force: true });
    }
    if (failed.length > 0) throw new Error(failed.join(' / '));
  }

  /** 다음 슬롯에 맞춰 반복한다. 실패해도 멈추지 않는다. */
  start(): void {
    const arm = (): void => {
      const now = this.d.clock.now();
      const at = nextSlot(now);
      this.timer = this.d.clock.setTimer(() => {
        void this.runSlot(at)
          .catch((e: unknown) => this.d.log?.warn(`백업 오류: ${(e as Error).message}`))
          .finally(() => {
            if (this.timer) arm();
          });
      }, at - now);
    };
    arm();
  }

  async stop(): Promise<void> {
    this.timer?.cancel();
    this.timer = null;
    await this.running?.catch(() => undefined);
  }
}
