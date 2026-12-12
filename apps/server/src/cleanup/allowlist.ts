import { readdir, readFile, rm, lstat } from 'node:fs/promises';
import path from 'node:path';
import { and, eq, inArray, isNotNull, lt } from 'drizzle-orm';
import { TERMINAL_STATUSES } from '@devserver/shared';
import { listExpiredTrashEntries, markTrashPurged } from '../db/repos/index.js';
import { commandRuns, jobs, runs, tickets, ticketBranches } from '../db/schema/index.js';
import { inspectTree, isInside } from './fs-inspect.js';
import { liveProjects, globalNumber, worktreeRootOf } from './progress.js';
import { MS_DAY, type CleanupDeps, type CleanupTarget } from './types.js';

// 20 4절: 자동 삭제 허용 목록 A1~A8. 이 목록이 자동 삭제의 전부이며 설정으로 늘릴 수 없다(SEC-37 ①).
// 여기서는 "후보 대상"만 모으고, 보호·경과·사용 중 판정은 `evaluateTarget`이 한다.

/** A6: 홈 기준 상대 경로 → 실행 중이면 건너뛸 프로세스 이름 */
export const A6_CACHES: { rel: string; procs: string[] }[] = [
  { rel: '.npm/_cacache', procs: ['npm', 'node'] },
  { rel: '.cache/pip', procs: ['pip', 'pip3'] },
  { rel: '.cache/uv', procs: ['uv'] },
  { rel: '.cache/yarn', procs: ['yarn'] },
  { rel: '.local/share/pnpm/store', procs: ['pnpm'] },
  { rel: '.gradle/caches', procs: ['java', 'gradle'] },
  { rel: '.gradle/wrapper/dists', procs: ['java', 'gradle'] },
  { rel: '.pub-cache/hosted', procs: ['dart', 'flutter'] },
];

/** A8: 프로젝트 폴더 기준 빌드 산출물 */
export const A8_ARTIFACTS = [
  'build',
  'app/build',
  'android/build',
  'android/app/build',
  '.dart_tool',
  'android/.gradle',
  '.gradle',
  'node_modules',
  '.next',
] as const;

const BUILD_DEFS = ['pubspec.yaml', 'package.json'];
const LOCK_FILES = ['package-lock.json', 'yarn.lock', 'pnpm-lock.yaml'];

async function exists(p: string): Promise<boolean> {
  try {
    await lstat(p);
    return true;
  } catch {
    return false;
  }
}

/** A8의 ①~④(⑤ P5는 보호 검사). 충족하면 null, 아니면 사유 */
export async function artifactConditions(
  d: CleanupDeps,
  repoRoot: string,
  rel: string,
): Promise<string | null> {
  const ig = await d.git.run(repoRoot, ['check-ignore', '-q', '--', rel], { allowFailure: true });
  if (ig.code !== 0) return '① Git 무시 대상이 아님';
  const tracked = await d.git.run(repoRoot, ['ls-files', '--', rel], { allowFailure: true });
  if (tracked.code !== 0 || tracked.stdout.trim() !== '')
    return '② 폴더 안에 추적 중인 파일이 있음';
  const parentRel = path.dirname(rel);
  const parent = path.join(repoRoot, parentRel);
  let names: string[] = [];
  try {
    names = await readdir(parent);
  } catch {
    return '③ 상위 폴더를 읽지 못함';
  }
  const hasDef = names.some(
    (n) =>
      BUILD_DEFS.includes(n) || n.startsWith('build.gradle') || n.startsWith('settings.gradle'),
  );
  if (!hasDef) return '③ 같은 상위에 빌드 정의가 없음';
  if (path.basename(rel) === 'node_modules') {
    const lockArgs = LOCK_FILES.map((f) => path.join(parentRel, f));
    const lk = await d.git.run(repoRoot, ['ls-files', '--', ...lockArgs], { allowFailure: true });
    if (lk.code !== 0 || lk.stdout.trim() === '') return '④ 추적 중인 잠금 파일이 없음';
  }
  return null;
}

const ARTIFACT_PACKAGE_DIRS = new Set(['node_modules', '.dart_tool']);
export const isPackageArtifact = (rel: string): boolean =>
  ARTIFACT_PACKAGE_DIRS.has(path.basename(rel));

// ---------- A1 ----------

/** 보존 기간이 지난 서버 로그와 종료된 티켓의 run·명령 로그를 지운다(14 3.1절의 일일 정리를 앞당김). */
export async function purgeExpiredLogs(d: CleanupDeps): Promise<{ freedBytes: number }> {
  const { repo, env, clock } = d;
  const logsRoot = path.join(env.dataRoot, 'logs');
  const now = clock.now();
  let freed = 0;
  const serverDays = globalNumber(repo, 'logs.serverRetentionDays', 30);
  const runDays = globalNumber(repo, 'logs.runRetentionDays', 90);

  const serverDir = path.join(logsRoot, 'server');
  let names: string[] = [];
  try {
    names = await readdir(serverDir);
  } catch {
    /* 아직 없음 */
  }
  for (const n of names) {
    const f = path.join(serverDir, n);
    const st = await lstat(f).catch(() => null);
    if (!st || !st.isFile() || now - st.mtimeMs < serverDays * MS_DAY) continue;
    freed += st.size;
    await rm(f, { force: true });
  }

  // 종료된 티켓의 run·명령 로그만(미종료 티켓은 지우지 않음)
  const cutoff = now - runDays * MS_DAY;
  const doneTickets = repo.db
    .select({ id: tickets.id })
    .from(tickets)
    .where(inArray(tickets.status, [...TERMINAL_STATUSES]));
  const runRows = repo.db
    .select({ logDir: runs.logDir })
    .from(runs)
    .where(
      and(isNotNull(runs.endedAt), lt(runs.endedAt, cutoff), inArray(runs.ticketId, doneTickets)),
    )
    .all();
  const cmdRows = repo.db
    .select({ logPath: commandRuns.logPath })
    .from(commandRuns)
    .where(
      and(
        isNotNull(commandRuns.endedAt),
        lt(commandRuns.endedAt, cutoff),
        inArray(
          commandRuns.jobId,
          repo.db.select({ id: jobs.id }).from(jobs).where(inArray(jobs.ticketId, doneTickets)),
        ),
      ),
    )
    .all();
  for (const p of [...runRows.map((r) => r.logDir), ...cmdRows.map((r) => r.logPath)]) {
    if (!path.isAbsolute(p) || !isInside(logsRoot, p) || p === logsRoot) continue;
    const t = await inspectTree(p).catch(() => null);
    if (!t) continue;
    freed += t.bytes;
    await rm(p, { recursive: true, force: true });
  }
  return { freedBytes: freed };
}

// ---------- A3 휴지통 ----------

async function trashTargets(d: CleanupDeps): Promise<CleanupTarget[]> {
  const base = path.join(d.env.homeDir, '.local', 'share', 'Trash');
  let infos: string[];
  try {
    infos = await readdir(path.join(base, 'info'));
  } catch {
    return [];
  }
  const out: CleanupTarget[] = [];
  const limit = d.clock.now() - 30 * MS_DAY;
  for (const f of infos.filter((n) => n.endsWith('.trashinfo'))) {
    const infoPath = path.join(base, 'info', f);
    const text = await readFile(infoPath, 'utf8').catch(() => '');
    const m = /^DeletionDate=(.+)$/m.exec(text);
    const when = m ? Date.parse(`${m[1]!.trim()}Z`.replace(/ZZ?$/, 'Z')) : NaN;
    if (!Number.isFinite(when) || when > limit) continue;
    const name = f.slice(0, -'.trashinfo'.length);
    const filePath = path.join(base, 'files', name);
    if (!(await exists(filePath))) continue;
    out.push({
      rule: 'A3',
      path: filePath,
      projectId: null,
      minAgeMs: 0,
      tool: async () => {
        const a = await d.deleter.remove(filePath);
        if (!a.ok) throw new Error(a.error ?? 'rm 실패');
        const b = await d.deleter.remove(infoPath);
        if (!b.ok) throw new Error(b.error ?? 'rm 실패');
        return {};
      },
    });
  }
  return out;
}

async function rootdTool(
  d: CleanupDeps,
  cmd: Parameters<CleanupDeps['rootd']['call']>[0],
): Promise<{ freedBytes?: number; skipReason?: string }> {
  const r = await d.rootd.call(cmd);
  if (!r.ok) return { skipReason: r.error ?? '도우미가 거부함' };
  return r.freedBytes === undefined ? {} : { freedBytes: r.freedBytes };
}

// ---------- 전체 ----------

export async function collectAllowlistTargets(d: CleanupDeps): Promise<CleanupTarget[]> {
  const { env, repo, clock } = d;
  const now = clock.now();
  const out: CleanupTarget[] = [];

  // A1
  out.push({
    rule: 'A1',
    path: path.join(env.dataRoot, 'logs'),
    projectId: null,
    minAgeMs: 0,
    allowDataRoot: true,
    tool: async () => purgeExpiredLogs(d),
    estimate: () => Promise.resolve(0),
  });

  // A2: 보관 30일이 끝난 휴지통만(expiresAt)
  const trashRoot = path.join(env.dataRoot, 'trash');
  for (const e of listExpiredTrashEntries(repo, now)) {
    if (!isInside(trashRoot, e.trashPath) || e.trashPath === trashRoot) continue;
    if (!(await exists(e.trashPath))) {
      markTrashPurged(repo, e.id);
      continue;
    }
    out.push({
      rule: 'A2',
      path: e.trashPath,
      projectId: e.projectId,
      minAgeMs: 0,
      allowDataRoot: true,
      onDeleted: () => markTrashPurged(repo, e.id),
    });
  }

  // A3: 호스트 임시 파일(도우미 tmp-clean), 사용자 휴지통
  out.push({
    rule: 'A3',
    path: env.tmpDirs[0] ?? '/tmp',
    projectId: null,
    minAgeMs: 0,
    needsRootd: true,
    tool: () => rootdTool(d, { cmd: 'tmp-clean' }),
    estimate: async () => {
      const r = await d.rootd.call({ cmd: 'tmp-clean', dryRun: true });
      return r.freedBytes ?? 0;
    },
  });
  out.push(...(await trashTargets(d)));

  // A4
  out.push(
    {
      rule: 'A4',
      path: '/var/cache/apt/archives',
      projectId: null,
      minAgeMs: 0,
      needsRootd: true,
      tool: () => rootdTool(d, { cmd: 'apt-clean' }),
    },
    {
      rule: 'A4',
      path: '/var/log/journal',
      projectId: null,
      minAgeMs: 0,
      needsRootd: true,
      tool: () => rootdTool(d, { cmd: 'journal-vacuum' }),
    },
  );

  // A5: 완료·취소 티켓의 남은 worktree
  const wtRoot = worktreeRootOf(repo, env.dataRoot);
  const wtRows = repo.db
    .select({
      path: ticketBranches.worktreePath,
      projectId: tickets.projectId,
      completedAt: tickets.completedAt,
    })
    .from(ticketBranches)
    .innerJoin(tickets, eq(tickets.id, ticketBranches.ticketId))
    .where(
      and(isNotNull(ticketBranches.worktreePath), inArray(tickets.status, [...TERMINAL_STATUSES])),
    )
    .all();
  const projects = new Map(liveProjects(repo).map((p) => [p.id, p]));
  for (const w of wtRows) {
    const p = projects.get(w.projectId);
    if (!p || !w.path || !isInside(wtRoot, w.path) || !(await exists(w.path))) continue;
    const wt = w.path;
    const endedAt = w.completedAt ?? 0;
    out.push({
      rule: 'A5',
      path: wt,
      projectId: p.id,
      minAgeMs: 0,
      allowDataRoot: true,
      skipRepoCheck: true,
      ageBasis: () => Promise.resolve(endedAt),
      extraCheck: async () => {
        const s = await d.git.run(wt, ['status', '--porcelain'], { allowFailure: true });
        if (s.code !== 0) return 'worktree 상태를 확인하지 못함';
        return s.stdout.trim() === '' ? null : '커밋하지 않은 변경이 있는 worktree';
      },
      tool: async () => {
        const r = await d.git.run(p.folderPath, ['worktree', 'remove', wt], { allowFailure: true });
        if (r.code !== 0) throw new Error(r.stderr.trim().split('\n')[0] || 'worktree remove 실패');
        return {};
      },
    });
  }
  // minAge가 ageBasis(티켓 종료 시각)로 판정되도록 1일을 건다
  for (const t of out) if (t.rule === 'A5') t.minAgeMs = MS_DAY;

  // A6
  const pubGlobal = path.join(env.homeDir, '.pub-cache', 'global_packages');
  const pubGlobalUsed = await readdir(pubGlobal)
    .then((n) => n.length > 0)
    .catch(() => false);
  for (const c of A6_CACHES) {
    if (c.rel === '.pub-cache/hosted' && pubGlobalUsed) continue; // 후보(5절)로만 보고
    const abs = path.join(env.homeDir, c.rel);
    if (!(await exists(abs))) continue;
    out.push({
      rule: 'A6',
      path: abs,
      projectId: null,
      minAgeMs: 7 * MS_DAY,
      packageDir: true,
      extraCheck: async () => {
        const running = await d.openPaths.runningComms();
        const hit = c.procs.find((n) => running.has(n));
        return hit ? `사용 중(${hit} 실행 중)` : null;
      },
    });
  }

  // A7 / A8
  for (const p of projects.values()) {
    const cache = path.join(env.dataRoot, 'cache', p.slug);
    if (await exists(cache)) {
      out.push({
        rule: 'A7',
        path: cache,
        projectId: p.id,
        minAgeMs: 7 * MS_DAY,
        allowDataRoot: true,
        packageDir: true,
      });
    }
    if (p.isSystem || p.status === 'setup') continue;
    const skip = new Set<string>([...A8_ARTIFACTS.map((a) => path.basename(a)), '.git']);
    let sourceNewest: number | null = null;
    const ageBasis = async (): Promise<number> => {
      if (sourceNewest === null) {
        const t = await inspectTree(p.folderPath, {
          skipNames: skip,
          maxEntries: 200_000,
          now: () => clock.now(),
        });
        sourceNewest = t.newestMtimeMs;
      }
      return Math.max(p.lastActivityAt, sourceNewest);
    };
    for (const rel of A8_ARTIFACTS) {
      const abs = path.join(p.folderPath, rel);
      if (!(await exists(abs))) continue;
      out.push({
        rule: 'A8',
        path: abs,
        projectId: p.id,
        minAgeMs: 14 * MS_DAY,
        packageDir: isPackageArtifact(rel),
        ageBasis,
        extraCheck: () => artifactConditions(d, p.folderPath, rel),
      });
    }
  }
  return out;
}
