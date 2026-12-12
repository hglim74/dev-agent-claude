// 09 4.2절(FR-GIT-17): 일시정지·대기 중인 worktree에는 서버가 변경 명령을 실행하지 않는다.
// 호출자(실행기·브리지)가 `hold`/`release`로 표시하고, 변경 명령을 쓰는 함수는 `isHeld`를 먼저 확인한다.

/** 대기 중인 worktree에 서버가 실행하지 않는 명령(09 4.2절) */
export const PAUSED_FORBIDDEN_COMMANDS = [
  'commit',
  'stash',
  'reset',
  'clean',
  'restore',
  'switch',
  'merge',
] as const;

export class PausedWorktrees {
  private readonly held = new Map<string, string>();

  hold(worktreePath: string, reason = 'paused'): void {
    this.held.set(worktreePath, reason);
  }

  release(worktreePath: string): void {
    this.held.delete(worktreePath);
  }

  isHeld(worktreePath: string): boolean {
    return this.held.has(worktreePath);
  }

  reasonOf(worktreePath: string): string | undefined {
    return this.held.get(worktreePath);
  }
}
