import http from 'node:http';
import type { AddressInfo } from 'node:net';

// 시험용 가짜 Slack HTTP 서버(loopback). 발송 API(`POST /api/chat.postMessage`, Webhook `POST /hook/...`)만
// 받고, 그 밖의 모든 요청(읽기 API 포함)은 404로 답하며 `forbidden`에 기록한다.
// 시험은 `expectNoReads()`로 읽기 호출이 0건임을 확인한다(ACC-SLK-1, SEC-15 ②).

export interface SlackCall {
  method: string;
  path: string;
  authorization: string | null;
  body: Record<string, unknown>;
}

export class FakeSlackServer {
  readonly calls: SlackCall[] = [];
  readonly forbidden: string[] = [];
  /** 0보다 크면 발송 요청에 이 상태로 답한다(실패 재현) */
  failStatus = 0;
  private server: http.Server | null = null;

  async start(): Promise<void> {
    this.server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const path = (req.url ?? '').split('?')[0] ?? '';
        const method = req.method ?? 'GET';
        const isSend =
          method === 'POST' && (path === '/api/chat.postMessage' || path.startsWith('/hook/'));
        if (!isSend) {
          this.forbidden.push(`${method} ${path}`);
          res.writeHead(404, { 'content-type': 'application/json' }).end('{"ok":false}');
          return;
        }
        let body: Record<string, unknown> = {};
        try {
          body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
        } catch {
          /* 본문이 JSON이 아니면 빈 값으로 기록 */
        }
        this.calls.push({
          method,
          path,
          authorization: (req.headers.authorization as string | undefined) ?? null,
          body,
        });
        if (this.failStatus > 0) {
          res
            .writeHead(this.failStatus, { 'content-type': 'application/json' })
            .end('{"ok":false}');
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
      });
    });
    await new Promise<void>((r) => this.server!.listen(0, '127.0.0.1', r));
  }

  get url(): string {
    return `http://127.0.0.1:${(this.server!.address() as AddressInfo).port}`;
  }

  expectNoReads(): void {
    if (this.forbidden.length > 0) {
      throw new Error(`Slack 읽기·허용 밖 API 호출이 있었습니다: ${this.forbidden.join(', ')}`);
    }
  }

  async stop(): Promise<void> {
    const s = this.server;
    this.server = null;
    if (s) await new Promise<void>((r) => s.close(() => r()));
  }
}
