import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

// 10 6절(FR-REL-4)·7.3절 PIN-2: 산출물 보관. 위치는 `<dataRoot>/artifacts/<slug>/<티켓키>/<attempt_no>/`.
// 폴더 700·파일 600. 임시 이름으로 복사한 뒤 이름을 바꿔 확정하고, 확정한 파일은 덮어쓰지 않는다.

const DAY_MS = 86_400_000;
/** 프로젝트별로 계속 보관하는 최근 `done` 릴리즈 수 */
export const KEEP_RECENT_DONE = 10;
export const DONE_RETENTION_DAYS = 90;
export const DISCARDED_RETENTION_DAYS = 30;

export const MAPPING_CANDIDATES = [
  'build/app/outputs/mapping/release/mapping.txt',
  'app/build/outputs/mapping/release/mapping.txt',
] as const;

export function artifactsRoot(dataRoot: string): string {
  return path.join(dataRoot, 'artifacts');
}

/** `dataRoot` 기준 상대 경로(DB `releases.artifact_path`) */
export function artifactRelDir(slug: string, ticketKey: string, attemptNo: number): string {
  return path.posix.join('artifacts', slug, ticketKey, String(attemptNo));
}

export function sha256File(file: string): string {
  const h = createHash('sha256');
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.allocUnsafe(1 << 20);
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      h.update(buf.subarray(0, n));
    }
  } finally {
    fs.closeSync(fd);
  }
  return h.digest('hex');
}

export interface ReleaseJson {
  versionName: string;
  versionCode: number | null;
  tagName: string;
  commitSha: string;
  sha256: string;
  buildCommand: string;
  toolVersions: Record<string, string>;
  builtAt: number;
  file: string;
}

export interface StoreInput {
  dataRoot: string;
  slug: string;
  ticketKey: string;
  attemptNo: number;
  /** worktree 안 산출물의 절대 경로 */
  sourceAbs: string;
  /** worktree 루트(매핑 파일을 찾는다) */
  worktree: string;
  meta: Omit<ReleaseJson, 'sha256' | 'file'>;
}

export type StoreResult =
  | {
      ok: true;
      relDir: string;
      fileName: string;
      sha256: string;
      sizeBytes: number;
      hasMapping: boolean;
    }
  | { ok: false; message: string };

/** 산출물·`release.json`·(있으면) 매핑 파일을 보관한다. 이미 확정된 산출물이 있으면 실패한다(덮어쓰지 않음). */
export function storeArtifact(input: StoreInput): StoreResult {
  const relDir = artifactRelDir(input.slug, input.ticketKey, input.attemptNo);
  const dir = path.join(input.dataRoot, relDir);
  const fileName = path.basename(input.sourceAbs);
  const finalFile = path.join(dir, fileName);
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(dir, 0o700);
    if (fs.existsSync(finalFile)) {
      return {
        ok: false,
        message: `이미 보관된 산출물이 있어 덮어쓰지 않습니다: ${relDir}/${fileName}`,
      };
    }
    const tmp = path.join(dir, `.${fileName}.tmp-${process.pid}`);
    fs.copyFileSync(input.sourceAbs, tmp);
    fs.chmodSync(tmp, 0o600);
    const sha = sha256File(tmp);
    const sourceSha = sha256File(input.sourceAbs);
    if (sha !== sourceSha) {
      fs.rmSync(tmp, { force: true });
      return { ok: false, message: '보관 사본의 SHA-256이 원본과 다릅니다' };
    }
    fs.renameSync(tmp, finalFile);
    let hasMapping = false;
    for (const rel of MAPPING_CANDIDATES) {
      const m = path.join(input.worktree, rel);
      if (fs.existsSync(m) && fs.statSync(m).isFile()) {
        const dest = path.join(dir, 'mapping.txt');
        fs.copyFileSync(m, dest);
        fs.chmodSync(dest, 0o600);
        hasMapping = true;
        break;
      }
    }
    const json: ReleaseJson = { ...input.meta, sha256: sha, file: fileName };
    const jsonTmp = path.join(dir, `.release.json.tmp-${process.pid}`);
    fs.writeFileSync(jsonTmp, `${JSON.stringify(json, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(jsonTmp, path.join(dir, 'release.json'));
    return {
      ok: true,
      relDir,
      fileName,
      sha256: sha,
      sizeBytes: fs.statSync(finalFile).size,
      hasMapping,
    };
  } catch (err) {
    return { ok: false, message: `산출물을 보관하지 못했습니다: ${(err as Error).message}` };
  }
}

/** 승인·업로드 직전 확인: 보관 파일의 SHA-256이 기대값과 같은가(PIN-3·5) */
export function verifyStoredArtifact(
  dataRoot: string,
  relDir: string,
  fileName: string,
  expectedSha256: string,
): boolean {
  try {
    return sha256File(path.join(dataRoot, relDir, fileName)) === expectedSha256;
  } catch {
    return false;
  }
}

/** 승인 전 "재시도"로 다시 빌드할 때 이 시도의 이전 보관물을 통째로 지운다(PIN-2) */
export function clearAttemptArtifacts(dataRoot: string, relDir: string): void {
  const abs = path.resolve(dataRoot, relDir);
  const root = path.resolve(artifactsRoot(dataRoot));
  if (!abs.startsWith(root + path.sep)) return; // 보관 폴더 밖은 지우지 않는다
  fs.rmSync(abs, { recursive: true, force: true });
}

// ───────── 보관 기간 ─────────

export interface RetentionRow {
  ticketId: string;
  projectId: string;
  attemptNo: number;
  /** 파일이 남아 있는 보관 경로(이미 지웠으면 null) */
  artifactPath: string | null;
  /** 티켓 상태 */
  status: string;
  /** 종료(done·canceled) 시각(ms). 종료 전이면 null */
  endedAt: number | null;
  /** 이 행이 이전 `attempt_no`의 보관물인가 */
  superseded: boolean;
}

/**
 * 10 6절 표: 만료된 보관물을 고른다.
 * - `done`: 프로젝트별 최근 10개는 계속 보관, 나머지는 완료 90일 후
 * - `canceled`·이전 attempt: 30일 후
 * - 종료되지 않은 현재 시도는 절대 고르지 않는다. 디스크가 부족해도 기간을 줄이지 않는다.
 */
export function selectExpiredArtifacts(
  rows: readonly RetentionRow[],
  nowMs: number,
): RetentionRow[] {
  const live = rows.filter((r) => r.artifactPath !== null);
  const out: RetentionRow[] = [];
  const doneByProject = new Map<string, RetentionRow[]>();
  for (const r of live) {
    if (r.superseded) {
      if (r.endedAt !== null && nowMs - r.endedAt >= DISCARDED_RETENTION_DAYS * DAY_MS) out.push(r);
      continue;
    }
    if (r.status === 'canceled') {
      if (r.endedAt !== null && nowMs - r.endedAt >= DISCARDED_RETENTION_DAYS * DAY_MS) out.push(r);
    } else if (r.status === 'done') {
      const list = doneByProject.get(r.projectId) ?? [];
      list.push(r);
      doneByProject.set(r.projectId, list);
    }
  }
  for (const list of doneByProject.values()) {
    list.sort((a, b) => (b.endedAt ?? 0) - (a.endedAt ?? 0));
    for (const r of list.slice(KEEP_RECENT_DONE)) {
      if (r.endedAt !== null && nowMs - r.endedAt >= DONE_RETENTION_DAYS * DAY_MS) out.push(r);
    }
  }
  return out;
}

/** 보관 폴더 안의 한 시도 폴더를 지운다. 보관 폴더 밖이면 지우지 않고 false. */
export function deleteArtifactDir(dataRoot: string, relDir: string): boolean {
  const abs = path.resolve(dataRoot, relDir);
  const root = path.resolve(artifactsRoot(dataRoot));
  if (!abs.startsWith(root + path.sep) || abs === root) return false;
  fs.rmSync(abs, { recursive: true, force: true });
  return true;
}
