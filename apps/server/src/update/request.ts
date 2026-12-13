import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';

// 21 8.1절: 서버가 `<dataRoot>/update/`에 쓰는 요청 파일. 서버는 자신을 교체하지 않고
// 요청만 남기며, 같은 폴더를 감시하는 `devserver-updater`가 실행한다.
// 형식은 updater(Step 52)와의 계약이므로 쓰기 전과 읽을 때 모두 검증한다.

export const UPDATE_DIR = 'update';
export const REQUEST_FILE = 'request.json';
export const OBSERVE_FILE = 'observe.json';
export const IDLE_FILE = 'idle.json';

const SHA = /^[0-9a-f]{7,64}$/;
export const TAG_RE = /^devserver-v(\d+)\.(\d+)\.(\d+)$/;

export const UpdateRequestSchema = z
  .object({
    version: z.literal(1),
    requestId: z.string().min(1).max(64),
    /** 실행 중 버전의 commit(C)과 반영할 머지 commit(M) */
    from: z.string().regex(SHA),
    to: z.string().regex(SHA),
    /** `devserver-vX.Y.Z` */
    tag: z.string().regex(TAG_RE),
    mode: z.enum(['auto', 'approved']),
    /** 승인한 사용자 ID(자동이면 null) */
    approver: z.string().min(1).max(64).nullable(),
    ticketId: z.string().min(1).max(64).nullable(),
    hasMigration: z.boolean(),
    requestedAt: z.number().int().nonnegative(),
  })
  .strict();
export type UpdateRequest = z.infer<typeof UpdateRequestSchema>;

/** 관찰 중(8.2절 9단계) 서버가 업데이트 프로세스에 알리는 사실 */
export const ObserveSchema = z
  .object({
    version: z.literal(1),
    requestId: z.string().min(1).max(64),
    events: z
      .array(
        z
          .object({
            kind: z.enum(['fingerprint_recurred', 'urgent_incident']),
            fingerprint: z.string().max(128).nullable(),
            ticketKey: z.string().max(64).nullable(),
            at: z.number().int().nonnegative(),
          })
          .strict(),
      )
      .max(100),
  })
  .strict();
export type Observe = z.infer<typeof ObserveSchema>;

/** 배정 일시정지 후 실행 중 작업이 0이 되었다는 서버의 신호(8.2절 4단계) */
export const IdleSchema = z
  .object({
    version: z.literal(1),
    requestId: z.string().min(1).max(64),
    /** 작업이 비었으면 true, 30분을 넘겨 포기하면 false */
    idle: z.boolean(),
    at: z.number().int().nonnegative(),
  })
  .strict();
export type Idle = z.infer<typeof IdleSchema>;

export function updateDir(dataRoot: string): string {
  return path.join(dataRoot, UPDATE_DIR);
}

/** 임시 파일에 쓴 뒤 이름을 바꿔 감시자가 반쯤 쓴 파일을 읽지 않게 한다. */
export function writeJsonAtomic(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

export function readJsonFile(file: string): unknown {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
  } catch {
    return undefined;
  }
}

export function writeUpdateRequest(dataRoot: string, req: UpdateRequest): void {
  const parsed = UpdateRequestSchema.parse(req);
  writeJsonAtomic(path.join(updateDir(dataRoot), REQUEST_FILE), parsed);
}

export function readUpdateRequest(dataRoot: string): UpdateRequest | null {
  const r = UpdateRequestSchema.safeParse(
    readJsonFile(path.join(updateDir(dataRoot), REQUEST_FILE)),
  );
  return r.success ? r.data : null;
}

export function clearUpdateRequest(dataRoot: string): void {
  fs.rmSync(path.join(updateDir(dataRoot), REQUEST_FILE), { force: true });
}

export function writeObserve(dataRoot: string, obs: Observe): void {
  writeJsonAtomic(path.join(updateDir(dataRoot), OBSERVE_FILE), ObserveSchema.parse(obs));
}

export function readObserve(dataRoot: string): Observe | null {
  const r = ObserveSchema.safeParse(readJsonFile(path.join(updateDir(dataRoot), OBSERVE_FILE)));
  return r.success ? r.data : null;
}

export function writeIdle(dataRoot: string, idle: Idle): void {
  writeJsonAtomic(path.join(updateDir(dataRoot), IDLE_FILE), IdleSchema.parse(idle));
}

/** 실행 버전(`v1.4.2` 또는 `1.4.2`)의 patch를 올린 태그. 이미 있는 태그면 더 큰 patch를 찾는다. */
export function nextTag(currentVersion: string, existingTags: readonly string[] = []): string {
  const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(currentVersion.trim());
  const [maj, min, pat] = m ? [Number(m[1]), Number(m[2]), Number(m[3])] : [0, 0, 0];
  const taken = new Set(existingTags);
  let next = pat + 1;
  while (taken.has(`devserver-v${maj}.${min}.${next}`)) next += 1;
  return `devserver-v${maj}.${min}.${next}`;
}
