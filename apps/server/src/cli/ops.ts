import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import type { Clock } from '../adapters/host/clock.js';
import type { BackupService } from '../backup/service.js';
import { markRestored, restoreCheck, restoreDb, RestoreError } from '../backup/restore.js';
import type { AdminIo } from './admin.js';

// 14 7.2절·15 7절: `devserver admin backup|restore|restore-check|dispatch status|pause|resume`.
// dispatch는 서버가 중지된 상태에서도 DB에 직접 쓴다.

export const OPS_COMMANDS = ['backup', 'restore', 'restore-check', 'dispatch'] as const;

export interface OpsContext {
  dataRoot: string;
  clock: Clock;
  /** `backup` 명령용(DB 연 뒤에 만든다) */
  backup?: () => BackupService;
}

function dbFile(dataRoot: string): string {
  return path.join(dataRoot, 'db', 'devserver.sqlite');
}

function dispatchStatus(file: string): { paused: boolean; running: number } {
  const sqlite = new Database(file, { readonly: true });
  try {
    const st = sqlite
      .prepare("SELECT value_json FROM server_state WHERE key='dispatch_paused'")
      .get() as { value_json: string } | undefined;
    const v = st ? (JSON.parse(st.value_json) as unknown) : false;
    const paused =
      v === true || (typeof v === 'object' && v !== null && (v as { on?: unknown }).on === true);
    const running = (
      sqlite.prepare("SELECT count(*) AS n FROM jobs WHERE state='running'").get() as { n: number }
    ).n;
    return { paused, running };
  } finally {
    sqlite.close();
  }
}

function setDispatch(file: string, paused: boolean, now: number): void {
  const sqlite = new Database(file);
  try {
    sqlite.pragma('busy_timeout = 5000');
    sqlite
      .prepare(
        'INSERT INTO server_state (key, value_json, updated_at) VALUES (?, ?, ?) ' +
          'ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, ' +
          'updated_at = max(excluded.updated_at, server_state.updated_at + 1)',
      )
      .run('dispatch_paused', JSON.stringify({ on: paused }), now);
  } finally {
    sqlite.close();
  }
}

export async function runOpsCommand(args: string[], io: AdminIo, ctx: OpsContext): Promise<number> {
  const [cmd, arg] = args;
  try {
    switch (cmd) {
      case 'backup': {
        if (!ctx.backup) throw new RestoreError('백업 서비스를 열 수 없습니다.');
        const r = await ctx.backup().runNow();
        if (!r.ok) {
          io.err(`백업 실패: ${r.error ?? '알 수 없음'}`);
          return 1;
        }
        io.out(`백업 완료(${r.sizeBytes} 바이트)${r.externalOk ? ', 외부 위치에도 복사' : ''}`);
        return 0;
      }
      case 'restore-check': {
        if (!arg) return usage(io);
        const v = restoreCheck(arg);
        io.out(`integrity_check ${v.integrity}`);
        io.out(`백업 시각 ${v.manifest.createdAt}, 마이그레이션 ${v.manifest.migrationCount}개`);
        for (const [t, n] of Object.entries(v.rowCounts)) io.out(`  ${t}: ${n}행`);
        return 0;
      }
      case 'restore': {
        if (!arg) return usage(io);
        const r = restoreDb(ctx.dataRoot, arg, ctx.clock.now());
        markRestored(r.dbFile, r.manifest, ctx.clock.now());
        if (r.brokenDir) io.out(`이전 db/를 보존했습니다: ${r.brokenDir}`);
        io.out(`복원했습니다(백업 시각 ${r.manifest.createdAt}). 배정은 멈춘 상태입니다.`);
        io.out('다음: sudo systemctl start devserver → 화면에서 14 7.3절 대조 후 배정 재개');
        return 0;
      }
      case 'dispatch': {
        const file = dbFile(ctx.dataRoot);
        if (!fs.existsSync(file)) throw new RestoreError(`DB가 없습니다: ${file}`);
        if (arg === 'status') {
          const s = dispatchStatus(file);
          io.out(`배정: ${s.paused ? '일시정지' : '동작 중'}, 실행 중 작업 ${s.running}개`);
          return 0;
        }
        if (arg === 'pause' || arg === 'resume') {
          setDispatch(file, arg === 'pause', ctx.clock.now());
          io.out(arg === 'pause' ? '배정을 일시정지했습니다.' : '배정을 재개했습니다.');
          return 0;
        }
        return usage(io);
      }
      default:
        return usage(io);
    }
  } catch (e) {
    if (e instanceof RestoreError || (e as Error).message) {
      io.err(`오류: ${(e as Error).message}`);
      return 1;
    }
    throw e;
  }
}

function usage(io: AdminIo): number {
  io.err(
    '사용법: devserver admin backup | restore <백업 폴더> | restore-check <백업 폴더|파일> | dispatch status|pause|resume',
  );
  return 2;
}
