// 11 5.1~5.2절: AI·설정 명령·배포 빌드·로컬 git은 모두 샌드박스 안에서만 실행한다(SEC-17).
// 이 파일은 실행 방식(bwrap·직접 실행)과 무관한 명세·인터페이스만 둔다.

/** P-AI=`claude`, P-CMD=설정 명령, P-DEPLOY=배포 빌드, P-GIT=로컬 `git` */
export type SandboxProfile = 'P-AI' | 'P-CMD' | 'P-DEPLOY' | 'P-GIT';

export interface SandboxSpec {
  profile: SandboxProfile;
  /** 이번 작업 폴더(절대 경로). 안팎의 경로가 같다. */
  workDir: string;
  /** 샌드박스 안의 홈(빈 tmpfs가 된다). 서버 계정의 실제 홈 경로 */
  homeDir: string;
  /** 해당 프로젝트의 `.git` 폴더. worktree의 `.git` 파일이 가리키는 곳이라 같은 경로로 마운트한다. */
  projectGitDir?: string;
  /** `logs/runs/<run-id>/inputs/`(P-AI만 읽기) */
  inputsDir?: string;
  /** `<dataRoot>/cache/<slug>/`(P-GIT 제외 읽기·쓰기) */
  cacheDir?: string;
  /** `<dataRoot>/claude-config/<slug>/`(P-AI만, `settings.json`은 읽기 전용) */
  claudeConfigDir?: string;
  /** 업로드 키 저장소(P-DEPLOY만 읽기) */
  uploadKeyDir?: string;
  /** 읽기 전용으로 보일 도구 경로(`claude`·Node·JDK·Flutter·Android SDK 등). 없는 경로는 건너뛴다. */
  toolPaths?: readonly string[];
  /**
   * 읽기·쓰기로 보일 도구 경로. 실행할 때마다 자기 폴더에 쓰는 도구용(Flutter SDK의 `bin/cache`, 호스트와 같은
   * 경로여야 SDK 패키지 설정이 다시 쓰이지 않는 pub 캐시). `toolPaths` 뒤에 마운트해 읽기 전용을 덮는다.
   */
  toolWritePaths?: readonly string[];
  /** 샌드박스 안 `PATH` 앞에 붙일 도구 폴더(예: `~/.local/bin`). `toolPaths`로도 보이게 해야 한다. */
  pathDirs?: readonly string[];
  /** 프로젝트 폴더에서 직접 실행하는 작업에서 빈 파일로 덮을 비밀 파일(작업 폴더 안 절대 경로) */
  maskFiles?: readonly string[];
  /** 전달할 환경 변수(허용 목록으로 이미 거른 값). 러너가 SEC-20으로 한 번 더 거른다. */
  env: Readonly<Record<string, string>>;
}

export interface WrapInput {
  command: string;
  args: readonly string[];
  cwd: string;
}

export interface WrappedCommand {
  command: string;
  args: string[];
}

export interface SandboxRunner {
  readonly kind: 'bwrap' | 'direct';
  /** 실행할 명령을 샌드박스 명령으로 감싼다. 규칙 위반이면 `SandboxError`. */
  wrap(input: WrapInput, spec: SandboxSpec): WrappedCommand;
}

export class SandboxError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SandboxError';
  }
}
