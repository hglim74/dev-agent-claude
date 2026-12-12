import net from 'node:net';

// 20 6절: root 권한이 필요한 항목은 `devserver-rootd`(소켓 `/run/devserver-rootd.sock`)의 고정 명령만 쓴다.
// 도우미가 없으면(ERR-CLN-5) 해당 항목만 `건너뜀(권한 도우미 없음)`으로 기록한다. 프로토콜: 한 줄 JSON 요청 → 한 줄 JSON 응답.

export const ROOTD_SOCKET = '/run/devserver-rootd.sock';

export type RootdCommand =
  | { cmd: 'apt-clean' }
  | { cmd: 'journal-vacuum' }
  | { cmd: 'tmp-clean'; dryRun?: boolean }
  | { cmd: 'open-paths'; path: string }
  | { cmd: 'docker-list' }
  | { cmd: 'docker-rm-image'; id: string }
  | { cmd: 'docker-rm-volume'; name: string }
  | { cmd: 'snap-remove'; name: string; revision: string };

export interface RootdResult {
  ok: boolean;
  /** 확보한 용량(바이트, 알 수 있을 때) */
  freedBytes?: number;
  data?: unknown;
  error?: string;
}

export class RootdUnavailableError extends Error {
  constructor(message = '권한 도우미 없음') {
    super(message);
    this.name = 'RootdUnavailableError';
  }
}

const IMAGE_ID = /^sha256:[0-9a-f]{64}$/;
const VOLUME_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const SNAP_NAME = /^[a-z0-9][a-z0-9-]*$/;
const SNAP_REV = /^[0-9]+$/;

/** 서버 쪽에서도 인자를 한 번 더 검증한다(도우미도 다시 검증). 틀리면 메시지를 돌려준다. */
export function validateRootdCommand(c: RootdCommand): string | null {
  switch (c.cmd) {
    case 'open-paths':
      return c.path.startsWith('/') && !c.path.includes('\0') ? null : '절대 경로가 아닙니다.';
    case 'docker-rm-image':
      return IMAGE_ID.test(c.id) ? null : '이미지 ID 형식이 아닙니다.';
    case 'docker-rm-volume':
      return VOLUME_NAME.test(c.name) ? null : '볼륨 이름 형식이 아닙니다.';
    case 'snap-remove':
      return SNAP_NAME.test(c.name) && SNAP_REV.test(c.revision)
        ? null
        : 'snap 인자 형식이 아닙니다.';
    default:
      return null;
  }
}

export interface RootdClient {
  status(): Promise<'ok' | 'not_installed' | 'error'>;
  /** 도우미가 없거나 응답이 없으면 `RootdUnavailableError` */
  call(command: RootdCommand): Promise<RootdResult>;
}

export class SocketRootdClient implements RootdClient {
  constructor(
    private readonly socketPath = ROOTD_SOCKET,
    private readonly timeoutMs = 60_000,
  ) {}

  async status(): Promise<'ok' | 'not_installed' | 'error'> {
    try {
      await this.exchange({ cmd: 'open-paths', path: '/' }, 3000);
      return 'ok';
    } catch (e) {
      if (e instanceof RootdUnavailableError) {
        return (e as RootdUnavailableError & { missing?: boolean }).missing
          ? 'not_installed'
          : 'error';
      }
      return 'error';
    }
  }

  call(command: RootdCommand): Promise<RootdResult> {
    const bad = validateRootdCommand(command);
    if (bad) return Promise.resolve({ ok: false, error: bad });
    return this.exchange(command, this.timeoutMs);
  }

  private exchange(command: RootdCommand, timeoutMs: number): Promise<RootdResult> {
    return new Promise((resolve, reject) => {
      const sock = net.connect(this.socketPath);
      let buf = '';
      let done = false;
      const finish = (fn: () => void): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        sock.destroy();
        fn();
      };
      const timer = setTimeout(
        () => finish(() => reject(new RootdUnavailableError('권한 도우미 응답 없음'))),
        timeoutMs,
      );
      sock.on('connect', () => sock.write(`${JSON.stringify(command)}\n`));
      sock.on('data', (d) => {
        buf += d.toString('utf8');
        const nl = buf.indexOf('\n');
        if (nl < 0) return;
        const line = buf.slice(0, nl);
        finish(() => {
          try {
            resolve(JSON.parse(line) as RootdResult);
          } catch {
            reject(new RootdUnavailableError('권한 도우미 응답을 읽을 수 없음'));
          }
        });
      });
      sock.on('error', (err: NodeJS.ErrnoException) =>
        finish(() => {
          const e = new RootdUnavailableError() as RootdUnavailableError & { missing?: boolean };
          e.missing = err.code === 'ENOENT' || err.code === 'ECONNREFUSED';
          reject(e);
        }),
      );
      sock.on('close', () =>
        finish(() => reject(new RootdUnavailableError('권한 도우미 연결이 끊김'))),
      );
    });
  }
}

/** 도우미를 설치하지 않은 경우의 기본값 */
export class NoRootdClient implements RootdClient {
  status(): Promise<'not_installed'> {
    return Promise.resolve('not_installed');
  }
  call(): Promise<RootdResult> {
    return Promise.reject(new RootdUnavailableError());
  }
}

/** 시험용: 명령별 응답을 지정한다. `available=false`면 도우미 없음. */
export class FakeRootdClient implements RootdClient {
  available = true;
  readonly calls: RootdCommand[] = [];
  responses = new Map<string, RootdResult>();
  /** `open-paths`에서 사용 중으로 답할 경로 접두어 */
  busyPaths = new Set<string>();

  status(): Promise<'ok' | 'not_installed'> {
    return Promise.resolve(this.available ? 'ok' : 'not_installed');
  }

  call(command: RootdCommand): Promise<RootdResult> {
    if (!this.available) return Promise.reject(new RootdUnavailableError());
    const bad = validateRootdCommand(command);
    if (bad) return Promise.resolve({ ok: false, error: bad });
    this.calls.push(command);
    if (command.cmd === 'open-paths') {
      const busy = [...this.busyPaths].some(
        (p) => command.path === p || command.path.startsWith(`${p}/`),
      );
      return Promise.resolve({ ok: true, data: { inUse: busy } });
    }
    return Promise.resolve(this.responses.get(command.cmd) ?? { ok: true, freedBytes: 0 });
  }
}
