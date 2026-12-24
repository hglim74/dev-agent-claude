import type { Spawner } from '../adapters/process/spawn.js';
import type { SetupResult } from './git/worktree.js';
import type { JobContext } from './job-runner.js';

// 09 4.1절 6번: 새 worktree(재생성 포함)에서 `setupCommand`를 실행한다. 빌드 슬롯을 잡는다(19 3절).

const TAIL_MAX = 16_000;
/** 실패 메시지에 담는 로그 끝 줄 수 */
const MESSAGE_TAIL_LINES = 20;

export interface SetupRunnerOptions {
  spawner: Spawner;
  /** 프로젝트 `setupCommand`. 비어 있으면 실행기를 만들지 않는다 */
  command: unknown;
  timeoutMs: number;
  env: Record<string, string>;
  ctx?: JobContext | null;
}

function tailLines(s: string, n: number): string {
  const lines = s.trimEnd().split('\n');
  return lines.length > n ? lines.slice(lines.length - n).join('\n') : s.trimEnd();
}

/**
 * `createTicketWorktree`·`ensureWorktree`의 `runSetup`으로 넘길 실행기를 만든다.
 * command가 비어 있으면 undefined를 돌려줘 setup을 건너뛰게 한다.
 */
export function makeSetupRunner(
  o: SetupRunnerOptions,
): ((worktreePath: string) => Promise<SetupResult>) | undefined {
  const command = typeof o.command === 'string' ? o.command.trim() : '';
  if (!command) return undefined;
  const { ctx } = o;

  return async (worktreePath: string): Promise<SetupResult> => {
    const release = ctx ? await ctx.acquireBuildSlot() : () => {};
    let out = '';
    const push = (c: string): void => {
      out = out + c;
      if (out.length > TAIL_MAX) out = out.slice(out.length - TAIL_MAX);
    };
    try {
      const proc = await o.spawner.spawn({
        command: 'bash',
        args: ['-c', command],
        cwd: worktreePath,
        env: o.env,
        stdin: '',
        onStdout: push,
        onStderr: push,
      });
      const handle = {
        pid: proc.pid,
        pgid: proc.pgid,
        startTicks: proc.startTicks,
        kill: (s: 'SIGTERM' | 'SIGKILL') => void proc.kill(s),
      };
      ctx?.registerProcess(handle);
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        proc.kill('SIGKILL');
      }, o.timeoutMs);
      const onAbort = (): void => void proc.kill('SIGTERM');
      ctx?.signal.addEventListener('abort', onAbort, { once: true });
      try {
        const exit = await proc.exited;
        const logTail = tailLines(out, MESSAGE_TAIL_LINES);
        if (timedOut) {
          const min = Math.round(o.timeoutMs / 60_000);
          return {
            ok: false,
            message: `setupCommand가 제한 시간(${min}분)을 넘겨 중단되었습니다: ${command}\n${logTail}`,
          };
        }
        if (ctx?.abortKind()) {
          return { ok: false, message: `setupCommand가 작업 중지로 중단되었습니다: ${command}` };
        }
        if (exit.code === 0) return { ok: true };
        return {
          ok: false,
          message: `setupCommand가 실패했습니다(종료 코드 ${exit.code ?? '없음'}): ${command}\n${logTail}`,
        };
      } finally {
        clearTimeout(timer);
        ctx?.signal.removeEventListener('abort', onAbort);
        ctx?.unregisterProcess(handle);
      }
    } finally {
      release();
    }
  };
}
