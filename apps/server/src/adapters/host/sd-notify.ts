import { execFile } from 'node:child_process';

// 02 8.3절·14 5.1절: systemd `Type=notify`(READY=1·STOPPING=1)와 watchdog(WATCHDOG=1, 20초마다).
// Node 표준 API는 unix datagram 소켓을 만들 수 없으므로 `systemd-notify`를 인자 배열로 실행한다
// (`NotifyAccess=all`이라 자식 프로세스의 통지도 받는다). `NOTIFY_SOCKET`이 없으면 아무것도 하지 않는다.

export const WATCHDOG_INTERVAL_MS = 20_000;

export interface SdNotifier {
  readonly enabled: boolean;
  /** `READY=1` 같은 `KEY=VALUE` 통지. 실패해도 던지지 않는다. */
  notify(...states: string[]): Promise<void>;
}

export class NoopNotifier implements SdNotifier {
  readonly enabled = false;
  async notify(): Promise<void> {}
}

export class SystemdNotifier implements SdNotifier {
  readonly enabled = true;

  constructor(
    private readonly bin = 'systemd-notify',
    private readonly timeoutMs = 5000,
  ) {}

  notify(...states: string[]): Promise<void> {
    return new Promise((resolve) => {
      execFile(this.bin, states, { timeout: this.timeoutMs }, () => resolve());
    });
  }
}

/** 시험용: 통지를 기록만 한다. */
export class FakeNotifier implements SdNotifier {
  readonly enabled = true;
  readonly sent: string[][] = [];

  async notify(...states: string[]): Promise<void> {
    this.sent.push(states);
  }

  get flat(): string[] {
    return this.sent.flat();
  }
}

export function createNotifier(env: NodeJS.ProcessEnv = process.env): SdNotifier {
  return env.NOTIFY_SOCKET ? new SystemdNotifier() : new NoopNotifier();
}

/** `WATCHDOG_USEC`가 있으면 그 1/3 이하(최대 20초)로 통지한다. 없으면 null(watchdog 꺼짐). */
export function watchdogIntervalMs(env: NodeJS.ProcessEnv = process.env): number | null {
  const usec = Number(env.WATCHDOG_USEC);
  if (!Number.isFinite(usec) || usec <= 0) return null;
  return Math.max(1000, Math.min(WATCHDOG_INTERVAL_MS, Math.floor(usec / 3000)));
}
