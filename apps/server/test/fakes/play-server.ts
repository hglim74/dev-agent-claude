import { createHash, createPublicKey, createVerify, type KeyObject } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

// 시험용 가짜 Google Play(androidpublisher v3) + OAuth 토큰 서버(loopback). 10 8절의 호출 순서와 오류를
// 재현한다. 시험 번들은 본문에 `versionCode=<n>`이 있는 텍스트 파일로 만든다. 실제 외부 호출은 0건이다(NB-1).

export interface PlayServerCall {
  method: string;
  /** `GET /androidpublisher/v3/...` 형식의 경로(질의 제외) */
  route: string;
  /** 정규화한 이름: `edits.insert`, `edits.commit` … */
  name: string;
  authorization: string | null;
}

interface Release {
  name?: string;
  versionCodes: string[];
  status: string;
  userFraction?: number;
  releaseNotes?: unknown;
}

interface Edit {
  pkg: string;
  tracks: Map<string, Release[]>;
  bundles: Map<number, string>;
}

interface AppState {
  tracks: Map<string, Release[]>;
  bundles: Map<number, string>;
}

interface Inject {
  name: string;
  status: number;
  reason?: string;
  message?: string;
  remaining: number;
}

export class FakePlayServer {
  readonly calls: PlayServerCall[] = [];
  /** 앱(패키지)별 반영된 상태. 등록하지 않은 패키지는 404(최초 등록 전) */
  readonly apps = new Map<string, AppState>();
  readonly issuedAssertions: string[] = [];
  /** 업로드된 번들 수(중복 업로드 확인용) */
  uploads = 0;
  /** true면 다음 `edits.commit`을 적용하지만 응답은 연결을 끊어 돌려준다(ACC-REL-4) */
  dropNextCommitResponse = false;
  /** true면 다음 번들 PUT을 절반만 저장하고 503으로 답한다(재개 시험) */
  interruptNextUpload = false;
  private readonly injects: Inject[] = [];
  private readonly edits = new Map<string, Edit>();
  private readonly sessions = new Map<
    string,
    { edit: string; chunks: Buffer[]; received: number }
  >();
  private seq = 0;
  private server: http.Server | null = null;
  private publicKey: KeyObject | null = null;

  /** 서비스 계정 서명 검증에 쓸 공개키를 지정한다(없으면 서명은 검사하지 않는다). */
  verifyWith(publicKeyPem: string): void {
    this.publicKey = createPublicKey(publicKeyPem);
  }

  addApp(pkg: string, state: Partial<AppState> = {}): AppState {
    const s: AppState = {
      tracks: state.tracks ?? new Map(),
      bundles: state.bundles ?? new Map(),
    };
    this.apps.set(pkg, s);
    return s;
  }

  /** `name`(예: `edits.commit`)에 대한 다음 `count`번 호출을 `status`로 실패시킨다. */
  fail(
    name: string,
    status: number,
    opts: { reason?: string; message?: string; count?: number } = {},
  ): void {
    this.injects.push({
      name,
      status,
      ...(opts.reason ? { reason: opts.reason } : {}),
      ...(opts.message ? { message: opts.message } : {}),
      remaining: opts.count ?? 1,
    });
  }

  /** 읽기가 아닌 호출(쓰기) 수. 승인 전 쓰기 0건 확인(ACC-REL-2)에 쓴다. */
  writeCalls(): PlayServerCall[] {
    return this.calls.filter(
      (c) =>
        c.name !== 'oauth.token' &&
        c.method !== 'GET' &&
        c.name !== 'edits.insert' &&
        c.name !== 'edits.delete',
    );
  }

  /** 토큰·조회용 edit을 포함해 Play API를 한 번이라도 부른 횟수 */
  count(name: string): number {
    return this.calls.filter((c) => c.name === name).length;
  }

  get url(): string {
    const a = this.server?.address() as AddressInfo;
    return `http://127.0.0.1:${a.port}`;
  }

  get tokenUrl(): string {
    return `${this.url}/token`;
  }

  async start(): Promise<void> {
    this.server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        try {
          this.handle(req, res, Buffer.concat(chunks));
        } catch (err) {
          res.writeHead(500).end(String(err));
        }
      });
    });
    await new Promise<void>((r) => this.server?.listen(0, '127.0.0.1', r));
  }

  async stop(): Promise<void> {
    await new Promise<void>((r) => (this.server ? this.server.close(() => r()) : r()));
    this.server = null;
  }

  private err(res: http.ServerResponse, status: number, reason: string, message: string): void {
    res
      .writeHead(status, { 'content-type': 'application/json' })
      .end(JSON.stringify({ error: { code: status, message, errors: [{ reason }] } }));
  }

  private handle(req: http.IncomingMessage, res: http.ServerResponse, body: Buffer): void {
    const url = new URL(req.url ?? '/', this.url);
    const method = req.method ?? 'GET';
    const p = url.pathname;
    const auth = (req.headers['authorization'] as string | undefined) ?? null;
    const json = (status: number, v: unknown): void => {
      res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(v));
    };

    if (p === '/token') {
      this.calls.push({
        method,
        route: `${method} ${p}`,
        name: 'oauth.token',
        authorization: null,
      });
      const assertion = new URLSearchParams(body.toString('utf8')).get('assertion') ?? '';
      this.issuedAssertions.push(assertion);
      const [h, c, s] = assertion.split('.');
      if (this.publicKey && h && c && s) {
        const v = createVerify('RSA-SHA256');
        v.update(`${h}.${c}`);
        if (!v.verify(this.publicKey, Buffer.from(s, 'base64url'))) {
          return json(401, { error: 'invalid_grant' });
        }
      }
      return json(200, { access_token: 'fake-access-token', expires_in: 3600 });
    }

    // 업로드 세션(재개 가능 업로드)
    const sess = /^\/upload-session\/(\w+)$/.exec(p);
    if (sess) {
      this.calls.push({
        method,
        route: `${method} ${p}`,
        name: 'upload.session',
        authorization: auth,
      });
      return this.handleSession(req, res, body, sess[1] as string);
    }

    const m =
      /^\/(upload\/)?androidpublisher\/v3\/applications\/([^/]+)\/edits(?:\/([^/:]+?))?(?::(commit|validate))?(?:\/(.*))?$/.exec(
        p,
      );
    if (!m) return json(404, { error: { code: 404, message: 'no route' } });
    const isUpload = Boolean(m[1]);
    const pkg = decodeURIComponent(m[2] as string);
    const editId = m[3];
    const action = m[4];
    const rest = m[5] ?? '';
    const name = this.nameOf(method, isUpload, editId, action, rest);
    this.calls.push({ method, route: `${method} ${p}`, name, authorization: auth });

    if (auth !== 'Bearer fake-access-token') {
      return this.err(res, 401, 'authError', 'Invalid Credentials');
    }
    const inj = this.injects.find((i) => i.name === name && i.remaining > 0);
    if (inj) {
      inj.remaining--;
      return this.err(res, inj.status, inj.reason ?? 'injected', inj.message ?? 'injected failure');
    }
    const app = this.apps.get(pkg);
    if (!app) return this.err(res, 404, 'applicationNotFound', `Package not found: ${pkg}`);

    if (name === 'edits.insert') {
      const id = `edit-${++this.seq}`;
      this.edits.set(id, {
        pkg,
        tracks: new Map([...app.tracks].map(([k, v]) => [k, structuredClone(v)])),
        bundles: new Map(app.bundles),
      });
      return json(200, { id, expiryTimeSeconds: '9999999999' });
    }
    const edit = editId ? this.edits.get(editId) : undefined;
    if (!edit) return this.err(res, 404, 'editNotFound', 'edit not found');

    switch (name) {
      case 'edits.delete':
        this.edits.delete(editId as string);
        return json(200, {});
      case 'edits.validate':
        return json(200, { id: editId });
      case 'edits.commit': {
        app.tracks = new Map([...edit.tracks].map(([k, v]) => [k, structuredClone(v)]));
        app.bundles = new Map(edit.bundles);
        this.edits.delete(editId as string);
        if (this.dropNextCommitResponse) {
          this.dropNextCommitResponse = false;
          req.socket.destroy();
          return;
        }
        return json(200, { id: editId });
      }
      case 'edits.bundles.list':
        return json(200, {
          bundles: [...edit.bundles].map(([versionCode, sha256]) => ({ versionCode, sha256 })),
        });
      case 'edits.bundles.upload': {
        const id = `s${++this.seq}`;
        this.sessions.set(id, { edit: editId as string, chunks: [], received: 0 });
        res.writeHead(200, { location: `${this.url}/upload-session/${id}` }).end('');
        return;
      }
      case 'edits.deobfuscationfiles.upload':
        return json(200, { deobfuscationFile: { symbolType: 'proguard' } });
      case 'edits.tracks.get': {
        const track = rest.split('/')[1] as string;
        const releases = edit.tracks.get(track);
        if (!releases) return this.err(res, 404, 'trackNotFound', `track ${track} has no releases`);
        return json(200, { track, releases });
      }
      case 'edits.tracks.update': {
        const track = rest.split('/')[1] as string;
        const b = JSON.parse(body.toString('utf8')) as { releases: Release[] };
        for (const r of b.releases) {
          for (const code of r.versionCodes) {
            if (!edit.bundles.has(Number(code))) {
              return this.err(res, 400, 'versionCodeNotFound', `Version code ${code} not uploaded`);
            }
          }
        }
        edit.tracks.set(track, b.releases);
        return json(200, { track, releases: b.releases });
      }
      default:
        return json(404, { error: { code: 404, message: `unhandled ${name}` } });
    }
  }

  private nameOf(
    method: string,
    isUpload: boolean,
    editId: string | undefined,
    action: string | undefined,
    rest: string,
  ): string {
    if (action) return `edits.${action}`;
    if (!editId) return 'edits.insert';
    if (method === 'DELETE' && !rest) return 'edits.delete';
    if (rest.startsWith('bundles')) {
      if (isUpload && method === 'POST') return 'edits.bundles.upload';
      return 'edits.bundles.list';
    }
    if (rest.includes('deobfuscationFiles')) return 'edits.deobfuscationfiles.upload';
    if (rest.startsWith('tracks'))
      return method === 'PUT' ? 'edits.tracks.update' : 'edits.tracks.get';
    return `edits.${method.toLowerCase()}`;
  }

  private handleSession(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    body: Buffer,
    id: string,
  ): void {
    const s = this.sessions.get(id);
    if (!s) return this.err(res, 404, 'sessionNotFound', 'no session');
    const range = (req.headers['content-range'] as string | undefined) ?? '';
    const total = Number(range.split('/')[1]);
    if (range.startsWith('bytes */')) {
      // 상태 조회
      if (s.received >= total && total > 0) return this.finishUpload(res, s);
      res.writeHead(308, s.received > 0 ? { range: `bytes=0-${s.received - 1}` } : {}).end('');
      return;
    }
    if (this.interruptNextUpload) {
      this.interruptNextUpload = false;
      const half = body.subarray(0, Math.max(1, Math.floor(body.length / 2)));
      s.chunks.push(half);
      s.received += half.length;
      return this.err(res, 503, 'backendError', 'try again');
    }
    s.chunks.push(body);
    s.received += body.length;
    return this.finishUpload(res, s);
  }

  private finishUpload(res: http.ServerResponse, s: { edit: string; chunks: Buffer[] }): void {
    const data = Buffer.concat(s.chunks);
    const edit = this.edits.get(s.edit);
    const code = /versionCode=(\d+)/.exec(data.toString('utf8'));
    if (!edit || !code) return this.err(res, 400, 'invalidBundle', 'not a valid bundle');
    const versionCode = Number(code[1]);
    const sha = createHash('sha256').update(data).digest('hex');
    const known = edit.bundles.get(versionCode);
    if (known !== undefined && known !== sha) {
      return this.err(
        res,
        403,
        'apkUpgradeVersionConflict',
        `Version code ${versionCode} has already been used.`,
      );
    }
    edit.bundles.set(versionCode, sha);
    this.uploads++;
    res
      .writeHead(200, { 'content-type': 'application/json' })
      .end(JSON.stringify({ versionCode, sha256: sha }));
  }
}
