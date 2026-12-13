import path from 'node:path';
import { z } from 'zod';
import { readJsonFile, updateDir } from './request.js';

// 21 8.1·8.3·9절: updater·monitor가 쓰는 `status.json`·`outage.json`을 서버가 읽는다(읽기 전용).

export const STATUS_FILE = 'status.json';
export const OUTAGE_FILE = 'outage.json';

/** 8.2절 단계 번호(1~10) */
export const FINAL_STEP = 10;
export const SWITCH_STEP = 6;
export const WAIT_IDLE_STEP = 4;

export const UpdateStatusSchema = z
  .object({
    version: z.literal(1),
    requestId: z.string().min(1).max(64),
    /** 진행 중인 단계(1~10) */
    step: z.number().int().min(0).max(FINAL_STEP),
    /** 진행 중이면 `running`, 끝났으면 `finished` */
    phase: z.enum(['running', 'finished']),
    /** `finished`일 때만. `returned`는 전환 전 중단(요청 취소·updater 재시작 후 중단 처리) */
    result: z.enum(['applied', 'failed', 'rolled_back', 'returned']).nullable().default(null),
    failureSummary: z.string().max(2000).nullable().default(null),
    previousReleasePath: z.string().max(1024).nullable().default(null),
    backupPath: z.string().max(1024).nullable().default(null),
    hasMigration: z.boolean().default(false),
    /** 4단계 대기를 다시 시도한 횟수(최대 3회) */
    waitRetryCount: z.number().int().min(0).max(10).default(0),
    /** 관리자가 미리 배정을 멈췄었는지(8단계에서 유지) */
    dispatchWasPaused: z.boolean().default(false),
    /** 새 버전 정보 */
    fromVersion: z.string().max(64).nullable().default(null),
    toVersion: z.string().max(64).nullable().default(null),
    switchedAt: z.number().int().nonnegative().nullable().default(null),
    updatedAt: z.number().int().nonnegative(),
  })
  .strict();
export type UpdateStatus = z.infer<typeof UpdateStatusSchema>;

export const OutageSchema = z
  .object({
    version: z.literal(1),
    startedAt: z.number().int().nonnegative(),
    endedAt: z.number().int().nonnegative().nullable().default(null),
    runningVersion: z.string().max(64).nullable().default(null),
    lastFatal: z.string().max(500).nullable().default(null),
  })
  .strict();
export type Outage = z.infer<typeof OutageSchema>;

export function readUpdateStatus(dataRoot: string): UpdateStatus | null {
  const r = UpdateStatusSchema.safeParse(readJsonFile(path.join(updateDir(dataRoot), STATUS_FILE)));
  return r.success ? r.data : null;
}

export function readOutage(dataRoot: string): Outage | null {
  const r = OutageSchema.safeParse(readJsonFile(path.join(updateDir(dataRoot), OUTAGE_FILE)));
  return r.success ? r.data : null;
}

/**
 * 8.3절 마지막 항목: updater가 중간에 죽었다가 재시작할 때의 처리 방향.
 * 전환(6단계) 전이면 중단 처리·배정 복귀, 전환 후면 7단계부터 다시. 서버의 기동 복구(7단계 연결)가 같은 규칙으로 해석한다.
 */
export type RecoveryAction =
  | { kind: 'none' }
  | { kind: 'abort_before_switch' }
  | { kind: 'resume_checks' }
  | { kind: 'record_result'; result: 'applied' | 'failed' | 'rolled_back' | 'returned' };

export function recoveryActionFor(status: UpdateStatus | null): RecoveryAction {
  if (!status) return { kind: 'none' };
  if (status.phase === 'finished') {
    return status.result
      ? { kind: 'record_result', result: status.result }
      : { kind: 'abort_before_switch' };
  }
  return status.step < SWITCH_STEP || (status.step === SWITCH_STEP && status.switchedAt === null)
    ? { kind: 'abort_before_switch' }
    : { kind: 'resume_checks' };
}
