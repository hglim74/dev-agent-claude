import net from 'node:net';

// NB-1: loopback 이외 주소로의 소켓 연결을 예외로 만든다.

const LOOPBACK = /^(127\.\d+\.\d+\.\d+|::1|localhost|0\.0\.0\.0|::ffff:127\.\d+\.\d+\.\d+)$/i;

export function isLoopbackHost(host: string): boolean {
  return LOOPBACK.test(host.replace(/^\[|\]$/g, ''));
}

/** net.Socket.connect 인자에서 대상 호스트를 뽑는다. unix 소켓은 null(허용). */
export function targetHost(args: unknown[]): string | null {
  const first = args[0];
  if (first !== null && typeof first === 'object') {
    const o = first as { path?: string; host?: string };
    if (o.path) return null;
    return o.host ?? 'localhost';
  }
  if (typeof first === 'string' && Number.isNaN(Number(first))) return null; // IPC 경로
  const second = args[1];
  return typeof second === 'string' ? second : 'localhost';
}

const MARK = Symbol.for('devserver.test.netGuard');

export function installNetGuard(): void {
  const proto = net.Socket.prototype as unknown as Record<symbol, unknown> & {
    connect: (...a: unknown[]) => unknown;
  };
  if (proto[MARK]) return;
  const original = proto.connect;
  proto.connect = function (this: net.Socket, ...args: unknown[]) {
    const host = targetHost(args);
    if (host !== null && !isLoopbackHost(host)) {
      throw new Error(`[NB-1] loopback 이외 주소로의 연결이 차단되었습니다: ${host}`);
    }
    return original.apply(this, args);
  };
  proto[MARK] = true;
}
