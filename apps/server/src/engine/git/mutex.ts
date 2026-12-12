// 09 5.0절 "Git 직렬 구간": 공용 Git 폴더를 바꾸는 짧은 명령은 프로젝트별 프로세스 내 뮤텍스로 한 번에 1개씩 실행한다.
// 다른 프로젝트끼리는 병렬이다.

export class ProjectGitMutex {
  private readonly tails = new Map<string, Promise<void>>();

  /** `fn`을 해당 프로젝트의 직렬 구간에서 실행한다(FIFO). `fn`이 던져도 다음 대기자는 진행한다. */
  async run<T>(projectId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.tails.get(projectId) ?? Promise.resolve();
    let release!: () => void;
    const mine = new Promise<void>((r) => (release = r));
    const tail = prev.then(() => mine);
    this.tails.set(projectId, tail);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.tails.get(projectId) === tail) this.tails.delete(projectId);
    }
  }

  /** 시험·진단용: 대기 중이거나 실행 중인 프로젝트가 있는가 */
  isBusy(projectId: string): boolean {
    return this.tails.has(projectId);
  }
}
