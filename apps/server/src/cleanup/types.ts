import type { CleanupRule } from '@devserver/shared';
import type { Clock } from '../adapters/host/clock.js';
import type { DiskProbe } from '../adapters/host/disk-probe.js';
import type { Deleter } from '../adapters/host/delete.js';
import type { RootdClient } from '../adapters/host/rootd-client.js';
import type { GitCli } from '../adapters/git/index.js';
import type { LockProbe } from '../adapters/process/flock.js';
import type { RepoDeps } from '../db/repos/index.js';
import type { EventBus } from '../events/bus.js';
import type { ModuleLogger } from '../logging/index.js';
import type { OpenPathsProbe } from './proc-open.js';

// 20절 정리 엔진이 쓰는 공통 타입. 정리 경로에서는 `claude`를 호출하지 않는다(원칙 3).

export type { CleanupRule };

/** 호스트 경로·환경. 시험은 모두 FsRoot 아래 임시 경로로 바꾼다(NB-5·6). */
export interface CleanupEnv {
  homeDir: string;
  dataRoot: string;
  /** 서버 실행본(`~/apps/devserver/`, P2) */
  releaseDir: string;
  /** 호스트 임시 폴더(A3의 rootd `tmp-clean` 대상, 기본 `/tmp`·`/var/tmp`) */
  tmpDirs: string[];
  /** P7 개발 도구 설치 폴더 */
  toolDirs: string[];
  /** 서버가 지울 수 없는 대용량 후보를 찾을 홈 밖 경로 */
  hostRoots: string[];
  mountinfoPath: string;
  procRoot: string;
  /** `<dataRoot>/cleanup-reserve` 크기(기본 200MB) */
  reserveBytes: number;
  /** `snap list --all`의 `disabled` 리비전 목록(없으면 snap 후보 없음) */
  listDisabledSnaps?: () => Promise<{ name: string; revision: string; sizeBytes: number }[]>;
}

export interface CleanupDeps {
  repo: RepoDeps;
  bus: EventBus;
  clock: Clock;
  log: ModuleLogger;
  env: CleanupEnv;
  git: GitCli;
  disk: DiskProbe;
  deleter: Deleter;
  rootd: RootdClient;
  lockProbe: LockProbe;
  openPaths: OpenPathsProbe;
}

/** 대상 판정(3단계 검사)의 결과 */
export type Evaluation =
  | {
      ok: true;
      sizeBytes: number;
      modifiedAt: number | null;
      inode: number | null;
    }
  | { ok: false; reason: string; protected?: boolean; stale?: boolean };

export type ToolAction = () => Promise<{ freedBytes?: number; skipReason?: string }>;

/** 자동 삭제 대상 1개(허용 목록 A1~A8) */
export interface CleanupTarget {
  rule: CleanupRule;
  path: string;
  projectId: string | null;
  /** 최소 경과(ms). 항목 안 가장 최근 수정 시각 기준 */
  minAgeMs: number;
  /** 있으면 이름 바꾸기·`rm` 대신 도구가 지운다(7.1절 4·5단계 생략) */
  tool?: ToolAction;
  /** 도우미(rootd)가 필요한 항목 */
  needsRootd?: boolean;
  /** 이 항목에 한해 `<dataRoot>`·`.git`·P4 검사 예외(A1·A2·A5·A7, 패키지 폴더) */
  allowDataRoot?: boolean;
  packageDir?: boolean;
  /** 경과 기준 시각(epoch ms). 없으면 항목 안 가장 최근 수정 시각 */
  ageBasis?: () => Promise<number>;
  /** 도구가 지우는 항목의 예상 확보 용량(미리보기). 없으면 경로 크기 */
  estimate?: () => Promise<number>;
  /** P5(저장소 상태) 검사 생략(A5 `git worktree remove`) */
  skipRepoCheck?: boolean;
  /** 규칙별 추가 조건(7.1절 3단계). 실패하면 사유 */
  extraCheck?: () => Promise<string | null>;
  /** 이름 바꾸기 없이 직접 지우는 항목(휴지통 짝 등)의 크기 계산용 추가 경로 */
  extraPaths?: string[];
  /** 삭제 성공 뒤 호출(A2의 `purged_at` 표시 등) */
  onDeleted?: () => void;
}

export const MS_DAY = 86_400_000;
export const GB = 1_000_000_000;
