import { readFileSync } from 'node:fs';

// 19 9절: 시험 포트 범위 안에 이미 열린 포트가 있는지 보기 위한 읽기 전용 점검. 배정이 동기라 동기 읽기다.

export interface ListeningPorts {
  /** 지금 LISTEN 중인 TCP 포트 */
  listening(): ReadonlySet<number>;
}

/** `/proc/net/tcp`·`tcp6`의 LISTEN(상태 0A) 줄에서 로컬 포트를 모은다. */
export function parseProcNetTcp(text: string): number[] {
  const out: number[] = [];
  for (const line of text.split('\n').slice(1)) {
    const cols = line.trim().split(/\s+/);
    if (cols.length < 4 || cols[3] !== '0A') continue;
    const port = Number.parseInt(cols[1]?.split(':')[1] ?? '', 16);
    if (Number.isInteger(port)) out.push(port);
  }
  return out;
}

export class ProcNetListeningPorts implements ListeningPorts {
  constructor(private readonly files: readonly string[] = ['/proc/net/tcp', '/proc/net/tcp6']) {}

  listening(): ReadonlySet<number> {
    const out = new Set<number>();
    for (const f of this.files) {
      try {
        for (const p of parseProcNetTcp(readFileSync(f, 'utf8'))) out.add(p);
      } catch {
        // 읽을 수 없으면 그 파일은 없는 것으로 본다(IPv6 없음 등)
      }
    }
    return out;
  }
}

export class FakeListeningPorts implements ListeningPorts {
  readonly ports = new Set<number>();
  listening(): ReadonlySet<number> {
    return this.ports;
  }
}
