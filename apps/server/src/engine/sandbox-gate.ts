import type { Clock, TimerHandle } from '../adapters/host/clock.js';
import { runSandboxSelfCheck } from '../adapters/sandbox/self-check.js';
import type { SelfCheckInput, SelfCheckResult } from '../adapters/sandbox/self-check.js';
import { deleteServerState, getServerState, setServerState } from '../db/repos/server-state.js';
import type { RepoDeps } from '../db/repos/deps.js';

// 11 SEC-22·5.5절, ERR-AUTH-4: 샌드박스 자가 점검 게이트.
// 기동 시, 차단 중에는 5분마다 점검한다. 실패하면 `server_state.ai_blocked`를 켜 AI·빌드 배정을 0건으로 만들고
// (스케줄러가 읽는다) `action_required` 알림을 낸다. 통과하면 이 게이트가 켠 차단만 해제한다.

export const SANDBOX_RECHECK_MS = 5 * 60_000;
const KEY = 'ai_blocked';

export interface AiBlockedValue {
  blocked: true;
  /** 이 게이트가 켠 차단이면 `sandbox`(env-errors 등 다른 원인과 구분) */
  source: string;
  reason: string;
  at: number;
}

export interface SandboxGateOptions {
  repo: RepoDeps;
  clock: Clock;
  /** 점검 입력을 만든다(점검마다 새 임시 폴더를 쓰기 위해 함수) */
  buildCheck(): Promise<SelfCheckInput> | SelfCheckInput;
  /** 차단이 새로 켜질 때 `action_required` 알림 발송 */
  onBlocked?(reason: string, failures: readonly string[]): void;
  onCleared?(): void;
  intervalMs?: number;
  /** 시험용 대체 */
  check?(input: SelfCheckInput): Promise<SelfCheckResult>;
}

export class SandboxGate {
  private timer: TimerHandle | null = null;
  private stopped = false;
  private last: SelfCheckResult | null = null;

  constructor(private readonly opts: SandboxGateOptions) {}

  get lastResult(): SelfCheckResult | null {
    return this.last;
  }

  /** 지금 점검하고 결과를 `ai_blocked`에 반영한다. 점검 중 예외도 실패로 본다(안전한 쪽). */
  async check(): Promise<SelfCheckResult> {
    let result: SelfCheckResult;
    try {
      const input = await this.opts.buildCheck();
      result = await (this.opts.check ?? runSandboxSelfCheck)(input);
    } catch (e) {
      const reason = `샌드박스 자가 점검 실패: ${(e as Error).message}`;
      result = { ok: false, failures: [(e as Error).message], reason };
    }
    this.last = result;
    this.apply(result);
    return result;
  }

  /** 기동 시 1회 점검하고, 차단 중이면 5분마다 다시 점검한다. */
  async start(): Promise<SelfCheckResult> {
    this.stopped = false;
    const r = await this.check();
    this.schedule();
    return r;
  }

  stop(): void {
    this.stopped = true;
    this.timer?.cancel();
    this.timer = null;
  }

  private schedule(): void {
    this.timer?.cancel();
    this.timer = null;
    if (this.stopped || this.last?.ok !== false) return;
    this.timer = this.opts.clock.setTimer(() => {
      void this.check()
        .catch(() => undefined)
        .finally(() => this.schedule());
    }, this.opts.intervalMs ?? SANDBOX_RECHECK_MS);
  }

  private apply(result: SelfCheckResult): void {
    const cur = getServerState<Partial<AiBlockedValue>>(this.opts.repo, KEY)?.value;
    const ours = typeof cur === 'object' && cur !== null && cur.source === 'sandbox';
    if (result.ok) {
      if (ours) {
        deleteServerState(this.opts.repo, KEY);
        this.opts.onCleared?.();
      }
      return;
    }
    const reason = result.reason ?? '샌드박스 자가 점검 실패';
    // 다른 원인(`claude` 로그인 등)의 차단을 덮어쓰지 않는다. 이미 같은 사유면 알림도 반복하지 않는다.
    if (cur !== undefined && !ours) return;
    const value: AiBlockedValue = {
      blocked: true,
      source: 'sandbox',
      reason,
      at: this.opts.clock.now(),
    };
    if (ours && cur.reason === reason) return;
    setServerState(this.opts.repo, KEY, value);
    this.opts.onBlocked?.(reason, result.failures);
  }
}
