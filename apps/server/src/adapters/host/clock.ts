// TP-3: 시각·타이머는 주입 가능한 Clock으로만 받는다. 시험은 FakeClock으로 시간을 앞으로 돌린다.

export interface TimerHandle {
  cancel(): void;
}

export interface Clock {
  /** 현재 시각(epoch ms) */
  now(): number;
  /** ms 뒤에 fn을 한 번 실행 */
  setTimer(fn: () => void, ms: number): TimerHandle;
  /** ms 동안 기다림 */
  sleep(ms: number): Promise<void>;
}

export class SystemClock implements Clock {
  now(): number {
    return Date.now();
  }

  setTimer(fn: () => void, ms: number): TimerHandle {
    const t = setTimeout(fn, ms);
    return { cancel: () => clearTimeout(t) };
  }

  sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}

interface FakeTimer {
  id: number;
  at: number;
  fn: () => void;
}

/** 시험용 시계: 실제로 기다리지 않고 advance()로 시각을 앞으로 돌리며 만기 타이머를 순서대로 실행한다. */
export class FakeClock implements Clock {
  private current: number;
  private seq = 0;
  private timers: FakeTimer[] = [];

  constructor(startMs = Date.UTC(2026, 0, 1, 0, 0, 0)) {
    this.current = startMs;
  }

  now(): number {
    return this.current;
  }

  get pendingTimers(): number {
    return this.timers.length;
  }

  setTimer(fn: () => void, ms: number): TimerHandle {
    const timer: FakeTimer = { id: ++this.seq, at: this.current + Math.max(0, ms), fn };
    this.timers.push(timer);
    return {
      cancel: () => {
        this.timers = this.timers.filter((t) => t.id !== timer.id);
      },
    };
  }

  sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      this.setTimer(resolve, ms);
    });
  }

  /** 시각을 ms만큼 앞으로 돌리고, 그 사이 만기된 타이머를 (시각, 등록 순서)대로 실행한다. */
  advance(ms: number): void {
    if (ms < 0) throw new RangeError('FakeClock.advance: 음수 시간은 허용되지 않습니다.');
    const target = this.current + ms;
    for (;;) {
      const due = this.timers
        .filter((t) => t.at <= target)
        .sort((a, b) => a.at - b.at || a.id - b.id)[0];
      if (!due) break;
      this.timers = this.timers.filter((t) => t.id !== due.id);
      this.current = Math.max(this.current, due.at);
      due.fn();
    }
    this.current = target;
  }

  /** advance 후 대기 중인 마이크로태스크(Promise 연쇄)를 비운다. */
  async advanceAsync(ms: number): Promise<void> {
    this.advance(ms);
    for (let i = 0; i < 10; i++) await Promise.resolve();
  }
}
