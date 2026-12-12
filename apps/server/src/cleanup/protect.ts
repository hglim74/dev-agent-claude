import { stat } from 'node:fs/promises';
import path from 'node:path';
import type { ProjectRow } from '../db/repos/index.js';
import { isInside, isP4File } from './fs-inspect.js';
import {
  excludePaths,
  globalString,
  liveProjects,
  projectBusyReason,
  worktreeRootOf,
} from './progress.js';
import type { CleanupDeps } from './types.js';

// 20 3절: 보호 대상. 자동 삭제와 후보 목록 모두에서 제외한다. 판단할 수 없으면(검사 실패) 보호로 본다(원칙 2).

export interface ProtectOptions {
  /** 이 항목에 한해 `<dataRoot>` 안 허용(A1·A2·A5·A7) */
  allowDataRoot?: boolean;
  /** 다운로드한 패키지 폴더(A6·A7·`node_modules/`·`.dart_tool/`): P4 예제 파일 예외 */
  packageDir?: boolean;
  /** P5(저장소 상태)를 이 항목에 적용하지 않음(A5 `git worktree remove`) */
  skipRepoCheck?: boolean;
  /** 이 프로젝트에 속한 항목(진행 중 검사는 이미 호출자가 함) */
  ownerProjectId?: string | null;
}

export class Protector {
  constructor(private readonly d: CleanupDeps) {}

  /** 프로젝트별 보호 경로(폴더, worktree, 서버 캐시, claude 설정)가 진행 중 프로젝트에 속하는지 */
  private projectRoots(p: ProjectRow): string[] {
    const { repo, env } = this.d;
    return [
      p.folderPath,
      path.join(worktreeRootOf(repo, env.dataRoot), p.slug),
      path.join(env.dataRoot, 'cache', p.slug),
      path.join(env.dataRoot, 'claude-config', p.slug),
    ];
  }

  /** 경로가 속한 프로젝트(진행 중 여부와 무관) */
  owningProject(abs: string): ProjectRow | null {
    for (const p of liveProjects(this.d.repo)) {
      if (this.projectRoots(p).some((r) => isInside(r, abs))) return p;
    }
    return null;
  }

  /** 3.1절 */
  busyProjectReason(abs: string): string | null {
    for (const p of liveProjects(this.d.repo)) {
      if (!this.projectRoots(p).some((r) => isInside(r, abs) || isInside(abs, r))) continue;
      const reason = projectBusyReason(this.d.repo, p, this.d.lockProbe);
      if (reason) return reason;
    }
    return null;
  }

  private fixedProtected(abs: string, o: ProtectOptions): string | null {
    const { env, repo } = this.d;
    if (path.basename(abs) === '.git' || abs.split(path.sep).includes('.git'))
      return '.git 폴더(P6)';
    if (isInside(env.releaseDir, abs) || isInside(abs, env.releaseDir)) return '서버 실행본(P2)';
    if (!o.allowDataRoot && (isInside(env.dataRoot, abs) || isInside(abs, env.dataRoot))) {
      return '서버 데이터(P3)';
    }
    if (o.allowDataRoot) {
      // 허용된 항목도 4절 A1·A2·A5·A7의 폴더 안에 있을 때만 예외다. 그 밖(DB·백업·첨부·산출물·claude-config·키)은 P3.
      const okDirs = [
        path.join(env.dataRoot, 'logs'),
        path.join(env.dataRoot, 'trash'),
        path.join(env.dataRoot, 'cache'),
        worktreeRootOf(repo, env.dataRoot),
      ];
      if (isInside(env.dataRoot, abs) && !okDirs.some((k) => isInside(k, abs))) {
        return '서버 데이터(P3)';
      }
    }
    for (const key of ['backup.dir', 'backup.externalDir']) {
      const b = globalString(repo, key);
      if (b && (isInside(b, abs) || isInside(abs, b))) return '서버 백업(P3)';
    }
    const home = env.homeDir;
    for (const dir of ['.config', '.ssh', '.gnupg', '.claude']) {
      const p = path.join(home, dir);
      if (isInside(p, abs) || isInside(abs, p)) return '키·인증 정보(P4)';
    }
    const android = path.join(home, '.android');
    if (isInside(android, abs) && isP4File(path.basename(abs)) && !abs.endsWith('.avd')) {
      return '키·인증 정보(P4)';
    }
    if (isP4File(path.basename(abs))) return '키·인증 정보(P4)';
    for (const t of [path.join(home, 'dev_tools'), ...env.toolDirs]) {
      if (isInside(t, abs) || isInside(abs, t)) return '개발 도구(P7)';
    }
    for (const x of excludePaths(repo)) {
      if (isInside(x, abs) || isInside(abs, x)) return '관리자 지정 보호 경로(P8)';
    }
    return null;
  }

  /** `.git`을 가진 가장 가까운 상위 폴더(저장소 루트). 홈·`/`까지만 올라간다. */
  private async repoRootOf(abs: string): Promise<string | null> {
    let cur = abs;
    for (let i = 0; i < 12; i++) {
      try {
        await stat(path.join(cur, '.git'));
        return cur;
      } catch {
        /* 없음 */
      }
      const up = path.dirname(cur);
      if (up === cur || up === this.d.env.homeDir || up === '/') return null;
      cur = up;
    }
    return null;
  }

  /** P5: 미커밋·미push 변경이 있는 저장소면 사유, 깨끗하면 null */
  async repoDirtyReason(repoRoot: string): Promise<string | null> {
    try {
      const st = await this.d.git.run(repoRoot, ['status', '--porcelain'], { allowFailure: true });
      if (st.code !== 0) return '저장소 상태를 확인하지 못함(P5)';
      if (st.stdout.trim() !== '') return '미커밋 변경이 있는 저장소(P5)';
      const unpushed = await this.d.git.run(
        repoRoot,
        ['log', '--branches', '--not', '--remotes', '--oneline', '-n', '1'],
        { allowFailure: true },
      );
      if (unpushed.code !== 0) return '저장소 상태를 확인하지 못함(P5)';
      if (unpushed.stdout.trim() !== '') return '미push commit이 있는 저장소(P5)';
      const stash = await this.d.git.run(repoRoot, ['stash', 'list'], { allowFailure: true });
      if (stash.code !== 0) return '저장소 상태를 확인하지 못함(P5)';
      if (stash.stdout.trim() !== '') return 'stash가 있는 저장소(P5)';
      return null;
    } catch {
      return '저장소 검사 실패(P5)';
    }
  }

  /** P1: 사용 중인 프로세스. 서버 계정이 못 보는 프로세스는 도우미가 확인한다. */
  async inUseReason(abs: string): Promise<string | null> {
    try {
      const u = await this.d.openPaths.inUse(abs);
      if (u) return `사용 중(${u.comm}, PID ${u.pid})`;
    } catch {
      return '사용 여부를 확인하지 못함(P1)';
    }
    try {
      const r = await this.d.rootd.call({ cmd: 'open-paths', path: abs });
      const inUse = (r.data as { inUse?: boolean } | undefined)?.inUse;
      if (r.ok && inUse) return '사용 중(다른 계정의 프로세스)';
    } catch {
      /* 도우미 없음: 서버 계정의 프로세스만 확인한다(6절) */
    }
    return null;
  }

  /** 스캔이 하위를 훑지 않을 폴더들(빠른 판정용). 개별 항목은 `check`로 다시 확인한다. */
  quickProtectedRoots(): string[] {
    const { env, repo } = this.d;
    const home = env.homeDir;
    const out = [
      env.releaseDir,
      env.dataRoot,
      ...['.config', '.ssh', '.gnupg', '.claude'].map((x) => path.join(home, x)),
      path.join(home, 'dev_tools'),
      ...env.toolDirs,
      ...excludePaths(repo),
    ];
    for (const key of ['backup.dir', 'backup.externalDir']) {
      const b = globalString(repo, key);
      if (b) out.push(b);
    }
    for (const p of liveProjects(repo)) {
      try {
        if (projectBusyReason(repo, p, this.d.lockProbe)) out.push(...this.projectRoots(p));
      } catch {
        out.push(...this.projectRoots(p));
      }
    }
    return out;
  }

  /** 보호 대상이면 사유. 아니면 null. */
  async check(abs: string, o: ProtectOptions = {}): Promise<string | null> {
    const fixed = this.fixedProtected(abs, o);
    if (fixed) return fixed;
    try {
      const busy = this.busyProjectReason(abs);
      if (busy) return busy;
    } catch {
      return '프로젝트 상태를 확인하지 못함';
    }
    if (!o.skipRepoCheck) {
      const root = await this.repoRootOf(abs);
      if (root) {
        const dirty = await this.repoDirtyReason(root);
        if (dirty) return dirty;
      }
    }
    return null;
  }
}
