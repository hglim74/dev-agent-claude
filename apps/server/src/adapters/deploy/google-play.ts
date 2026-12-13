import { createHash, createSign } from 'node:crypto';
import fs from 'node:fs';

// 10 8.2~8.4절: Google Play Developer API v3(androidpublisher) 직접 호출 어댑터.
// fastlane·Gradle 게시 플러그인은 쓰지 않는다. 호출은 서버 프로세스 안에서만 하고(9.3절),
// 토큰·키 내용은 어떤 기록에도 남기지 않는다. 기준 URL은 주입할 수 있어 시험은 가짜 HTTP 서버를 쓴다.

export const PLAY_SCOPE = 'https://www.googleapis.com/auth/androidpublisher';
export const PLAY_DEFAULT_BASE = 'https://androidpublisher.googleapis.com';
export const PLAY_DEFAULT_TOKEN_URL = 'https://oauth2.googleapis.com/token';
/** 429·5xx·네트워크 오류: 10초, 60초, 300초 뒤 최대 3회(8.2절) */
export const PLAY_RETRY_DELAYS_MS: readonly number[] = [10_000, 60_000, 300_000];

export type PlayTrackName = 'internal' | 'alpha' | 'beta' | 'production';
export type PlayReleaseStatus = 'draft' | 'inProgress' | 'halted' | 'completed';

export interface ServiceAccountKey {
  client_email: string;
  private_key: string;
  token_uri?: string;
}

export interface PlayCallRecord {
  /** 예: `edits.insert`, `edits.bundles.upload` */
  method: string;
  /** 응답 상태 코드. 응답이 없으면(네트워크 오류) null */
  status: number | null;
  /** 오류 사유 요약(비밀값 없음) */
  reason?: string;
  startedAt: number;
  endedAt: number;
}

export type PlayErrorKind =
  | 'auth' // 401·403: 키 폐기, 권한 부족
  | 'not_found' // 404: 앱 없음(최초 등록 전)
  | 'version_conflict' // versionCode 중복
  | 'signature' // 서명 인증서 불일치
  | 'forms' // 정책 설문·등록정보 누락으로 commit 거부
  | 'in_review' // CHANGES_ALREADY_IN_REVIEW
  | 'not_sendable' // 자동으로 심사에 보낼 수 없음
  | 'draft_only' // 게시 전 앱이라 draft만 허용
  | 'rate_limited'
  | 'server'
  | 'network'
  | 'other';

export class PlayApiError extends Error {
  constructor(
    readonly kind: PlayErrorKind,
    readonly status: number | null,
    readonly method: string,
    message: string,
  ) {
    super(message);
    this.name = 'PlayApiError';
  }

  get retryable(): boolean {
    return this.kind === 'rate_limited' || this.kind === 'server' || this.kind === 'network';
  }
}

/** 오류 문구·조건은 스펙상 "확인 필요"라 사유 코드와 문구를 함께 본다. */
export function classifyPlayError(status: number | null, text: string): PlayErrorKind {
  const t = text.toLowerCase();
  if (status === 429) return 'rate_limited';
  if (status !== null && status >= 500) return 'server';
  if (t.includes('changes_already_in_review') || t.includes('changesalreadyinreview'))
    return 'in_review';
  if (t.includes('changesnotsentforreview') || t.includes('cannot be sent for review'))
    return 'not_sendable';
  if (t.includes('draft app') || t.includes('only draft releases')) return 'draft_only';
  if (
    /version\s?code/.test(t) &&
    (t.includes('already been used') || t.includes('already used') || t.includes('conflict'))
  )
    return 'version_conflict';
  if (t.includes('apkupgradeversionconflict')) return 'version_conflict';
  if (t.includes('signature') || t.includes('certificate')) return 'signature';
  if (
    t.includes('policy') ||
    t.includes('declaration') ||
    t.includes('questionnaire') ||
    t.includes('store listing')
  )
    return 'forms';
  if (status === 401 || status === 403) return 'auth';
  if (status === 404) return 'not_found';
  return 'other';
}

export interface PlayReleaseEntry {
  name?: string;
  versionCodes: string[];
  status: PlayReleaseStatus;
  userFraction?: number;
  releaseNotes?: { language: string; text: string }[];
}

export interface PlayBundle {
  versionCode: number;
  sha256: string;
}

/** 8.4절 표의 원격 상태 */
export type RemoteState = 'present' | 'partial' | 'absent' | 'unknown';

export interface RemoteQuery {
  state: RemoteState;
  /** present: 트랙에서 본 값 */
  status?: PlayReleaseStatus;
  userFraction?: number | null;
  /** partial·present: 번들의 SHA-256(응답에 있을 때) */
  bundleSha256?: string | null;
  /** unknown: 사유 */
  reason?: string;
  /** unknown: 조회 실패의 분류(404면 앱이 없음, 401·403이면 권한) */
  errorKind?: PlayErrorKind;
}

export interface GooglePlayOptions {
  serviceAccount: ServiceAccountKey;
  packageName: string;
  baseUrl?: string;
  tokenUrl?: string;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /** 모든 호출의 메서드·상태·사유를 알린다(`command_runs.kind='deploy'`). 토큰·키는 담기지 않는다. */
  onCall?: (c: PlayCallRecord) => void;
  retryDelaysMs?: readonly number[];
}

interface Sent {
  status: number;
  headers: Headers;
  text: string;
}

function b64url(input: Buffer | string): string {
  return Buffer.from(input).toString('base64url');
}

export class GooglePlayClient {
  private readonly base: string;
  private readonly tokenUrl: string;
  private readonly doFetch: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private readonly delays: readonly number[];
  private token: { value: string; expiresAt: number } | null = null;

  constructor(private readonly o: GooglePlayOptions) {
    this.base = (o.baseUrl ?? PLAY_DEFAULT_BASE).replace(/\/+$/, '');
    this.tokenUrl = o.tokenUrl ?? o.serviceAccount.token_uri ?? PLAY_DEFAULT_TOKEN_URL;
    this.doFetch = o.fetch ?? fetch;
    this.sleep = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.now = o.now ?? Date.now;
    this.delays = o.retryDelaysMs ?? PLAY_RETRY_DELAYS_MS;
  }

  private get apps(): string {
    return `${this.base}/androidpublisher/v3/applications/${encodeURIComponent(this.o.packageName)}`;
  }

  private get uploads(): string {
    return `${this.base}/upload/androidpublisher/v3/applications/${encodeURIComponent(this.o.packageName)}`;
  }

  // ───────── 토큰 ─────────

  private async accessToken(): Promise<string> {
    if (this.token && this.token.expiresAt - 60_000 > this.now()) return this.token.value;
    const iat = Math.floor(this.now() / 1000);
    const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
    const claims = b64url(
      JSON.stringify({
        iss: this.o.serviceAccount.client_email,
        scope: PLAY_SCOPE,
        aud: this.tokenUrl,
        iat,
        exp: iat + 3600,
      }),
    );
    const signer = createSign('RSA-SHA256');
    signer.update(`${header}.${claims}`);
    const sig = signer.sign(this.o.serviceAccount.private_key).toString('base64url');
    const body = new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: `${header}.${claims}.${sig}`,
    }).toString();
    const res = await this.withRetry('oauth.token', () =>
      this.once('oauth.token', 'POST', this.tokenUrl, {
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body,
        auth: false,
      }),
    );
    let parsed: { access_token?: unknown; expires_in?: unknown };
    try {
      parsed = JSON.parse(res.text) as typeof parsed;
    } catch {
      throw new PlayApiError('other', res.status, 'oauth.token', '토큰 응답을 해석하지 못했습니다');
    }
    if (typeof parsed.access_token !== 'string') {
      throw new PlayApiError(
        'auth',
        res.status,
        'oauth.token',
        '토큰 응답에 access_token이 없습니다',
      );
    }
    const ttl = typeof parsed.expires_in === 'number' ? parsed.expires_in : 3600;
    this.token = { value: parsed.access_token, expiresAt: this.now() + ttl * 1000 };
    return this.token.value;
  }

  // ───────── 전송 ─────────

  /** 한 번 보낸다. 2xx가 아니면 `PlayApiError`. `okStatuses`에 있으면 오류로 보지 않는다. */
  private async once(
    method: string,
    verb: 'GET' | 'POST' | 'PUT' | 'DELETE',
    url: string,
    opts: {
      headers?: Record<string, string>;
      body?: string | Buffer;
      auth?: boolean;
      okStatuses?: readonly number[];
    } = {},
  ): Promise<Sent> {
    const startedAt = this.now();
    const headers: Record<string, string> = { ...opts.headers };
    if (opts.auth !== false) headers['authorization'] = `Bearer ${await this.accessToken()}`;
    let res: Response;
    try {
      res = await this.doFetch(url, {
        method: verb,
        headers,
        ...(opts.body !== undefined ? { body: opts.body } : {}),
      });
    } catch (err) {
      const reason = (err as Error).message.slice(0, 200);
      this.o.onCall?.({ method, status: null, reason, startedAt, endedAt: this.now() });
      throw new PlayApiError('network', null, method, `네트워크 오류: ${reason}`);
    }
    const text = await res.text().catch(() => '');
    const ok = (res.status >= 200 && res.status < 300) || opts.okStatuses?.includes(res.status);
    if (ok) {
      this.o.onCall?.({ method, status: res.status, startedAt, endedAt: this.now() });
      return { status: res.status, headers: res.headers, text };
    }
    const kind = classifyPlayError(res.status, text);
    const reason = errorSummary(text);
    this.o.onCall?.({ method, status: res.status, reason, startedAt, endedAt: this.now() });
    throw new PlayApiError(kind, res.status, method, `${method} ${res.status}: ${reason}`);
  }

  private async withRetry<T>(method: string, fn: () => Promise<T>, retry = true): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await fn();
      } catch (err) {
        const retryable = err instanceof PlayApiError && err.retryable;
        if (!retry || !retryable || attempt >= this.delays.length) throw err;
        await this.sleep(this.delays[attempt] as number);
        void method;
      }
    }
  }

  private async json<T>(
    method: string,
    verb: 'GET' | 'POST' | 'PUT' | 'DELETE',
    url: string,
    body?: unknown,
    retry = true,
  ): Promise<T> {
    const res = await this.withRetry(
      method,
      () =>
        this.once(method, verb, url, {
          ...(body !== undefined
            ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }
            : {}),
        }),
      retry,
    );
    if (res.text.trim() === '') return {} as T;
    try {
      return JSON.parse(res.text) as T;
    } catch {
      throw new PlayApiError('other', res.status, method, `${method}: 응답을 해석하지 못했습니다`);
    }
  }

  // ───────── edits ─────────

  async insertEdit(): Promise<string> {
    const r = await this.json<{ id?: string }>('edits.insert', 'POST', `${this.apps}/edits`, {});
    if (!r.id)
      throw new PlayApiError('other', null, 'edits.insert', 'edits.insert 응답에 id가 없습니다');
    return r.id;
  }

  /** 실패는 무시한다(8.3절). */
  async deleteEdit(editId: string): Promise<void> {
    try {
      await this.json('edits.delete', 'DELETE', `${this.apps}/edits/${editId}`);
    } catch {
      /* 무시 */
    }
  }

  async listBundles(editId: string): Promise<PlayBundle[]> {
    const r = await this.json<{ bundles?: { versionCode?: number; sha256?: string }[] }>(
      'edits.bundles.list',
      'GET',
      `${this.apps}/edits/${editId}/bundles`,
    );
    return (r.bundles ?? [])
      .filter((b) => typeof b.versionCode === 'number')
      .map((b) => ({
        versionCode: b.versionCode as number,
        sha256: (b.sha256 ?? '').toLowerCase(),
      }));
  }

  /**
   * 재개 가능 업로드(8.3절 3단계). 일시 오류가 나면 서버가 받은 위치를 조회해 이어 보낸다.
   * 응답에 `sha256`이 없으면 보낸 바이트의 값을 쓴다("확인 필요").
   */
  async uploadBundle(editId: string, file: string): Promise<PlayBundle> {
    const data = fs.readFileSync(file);
    const total = data.length;
    const method = 'edits.bundles.upload';
    const start = await this.withRetry(method, () =>
      this.once(method, 'POST', `${this.uploads}/edits/${editId}/bundles?uploadType=resumable`, {
        headers: {
          'x-upload-content-type': 'application/octet-stream',
          'x-upload-content-length': String(total),
          'content-type': 'application/json',
        },
        body: '{}',
      }),
    );
    const session = start.headers.get('location');
    if (!session)
      throw new PlayApiError('other', start.status, method, '업로드 위치(Location)가 없습니다');
    let offset = 0;
    for (let attempt = 0; ; attempt++) {
      try {
        const res = await this.once(method, 'PUT', session, {
          headers: {
            'content-type': 'application/octet-stream',
            'content-range': `bytes ${offset}-${total - 1}/${total}`,
          },
          body: data.subarray(offset),
        });
        return this.parseBundle(res, method, data);
      } catch (err) {
        if (!(err instanceof PlayApiError) || !err.retryable || attempt >= this.delays.length)
          throw err;
        await this.sleep(this.delays[attempt] as number);
        // 서버가 어디까지 받았는지 묻는다(재개).
        const probe = await this.once(method, 'PUT', session, {
          headers: { 'content-range': `bytes */${total}`, 'content-length': '0' },
          body: '',
          okStatuses: [308],
        }).catch(() => null);
        if (probe && probe.status === 308) {
          const m = /bytes=0-(\d+)/.exec(probe.headers.get('range') ?? '');
          offset = m ? Number(m[1]) + 1 : 0;
        } else if (probe && probe.status < 300) {
          return this.parseBundle(probe, method, data);
        }
      }
    }
  }

  private parseBundle(res: Sent, method: string, data: Buffer): PlayBundle {
    try {
      const b = JSON.parse(res.text) as { versionCode?: number; sha256?: string };
      if (typeof b.versionCode !== 'number') throw new Error('no versionCode');
      return {
        versionCode: b.versionCode,
        sha256: (b.sha256 ?? createHash('sha256').update(data).digest('hex')).toLowerCase(),
      };
    } catch {
      throw new PlayApiError('other', res.status, method, `${method}: 응답을 해석하지 못했습니다`);
    }
  }

  /** 8.3절 4단계: 매핑 파일(있을 때) */
  async uploadDeobfuscation(editId: string, versionCode: number, file: string): Promise<void> {
    const method = 'edits.deobfuscationfiles.upload';
    await this.withRetry(method, () =>
      this.once(
        method,
        'POST',
        `${this.uploads}/edits/${editId}/apks/${versionCode}/deobfuscationFiles/proguard?uploadType=media`,
        {
          headers: { 'content-type': 'application/octet-stream' },
          body: fs.readFileSync(file),
        },
      ),
    );
  }

  async getTrack(editId: string, track: PlayTrackName): Promise<PlayReleaseEntry[]> {
    const r = await this.json<{ releases?: PlayReleaseEntry[] }>(
      'edits.tracks.get',
      'GET',
      `${this.apps}/edits/${editId}/tracks/${track}`,
    );
    return r.releases ?? [];
  }

  async updateTrack(
    editId: string,
    track: PlayTrackName,
    release: PlayReleaseEntry,
  ): Promise<void> {
    await this.json('edits.tracks.update', 'PUT', `${this.apps}/edits/${editId}/tracks/${track}`, {
      track,
      releases: [release],
    });
  }

  async validate(editId: string): Promise<void> {
    await this.json('edits.validate', 'POST', `${this.apps}/edits/${editId}:validate`, {});
  }

  /**
   * `edits.commit`은 자동으로 반복하지 않는다(8.2절). 호출자가 먼저 원격을 조회한다.
   * `changesInReviewBehavior=ERROR_IF_IN_REVIEW`로 심사 중인 변경을 취소하지 않는다(8.3절).
   */
  async commit(editId: string, opts: { changesNotSentForReview?: boolean } = {}): Promise<void> {
    const q = new URLSearchParams({ changesInReviewBehavior: 'ERROR_IF_IN_REVIEW' });
    if (opts.changesNotSentForReview) q.set('changesNotSentForReview', 'true');
    await this.json(
      'edits.commit',
      'POST',
      `${this.apps}/edits/${editId}:commit?${q.toString()}`,
      {},
      false,
    );
  }

  // ───────── 8.4절: 반영 확인 ─────────

  /**
   * 새 edit을 만들어 트랙과 번들을 조회하고 조회용 edit을 지운다. 재실행·확인 때 항상 먼저 부른다.
   * 조회를 못 하면 `unknown`이며, 호출자는 자동으로 다시 올리지 않는다.
   */
  async queryRemote(a: {
    versionCode: number;
    track: PlayTrackName;
    /** 기대한 `status`. 없으면 어떤 상태든 트랙에 있으면 present */
    expectedStatus?: PlayReleaseStatus;
  }): Promise<RemoteQuery> {
    let editId: string;
    try {
      editId = await this.insertEdit();
    } catch (err) {
      return unknownOf(err);
    }
    try {
      const releases = await this.getTrack(editId, a.track).catch((err: unknown) => {
        // 트랙에 아직 릴리즈가 없으면 404가 올 수 있다(앱이 있을 때만 이 호출에 도달).
        if (err instanceof PlayApiError && err.kind === 'not_found')
          return [] as PlayReleaseEntry[];
        throw err;
      });
      const bundles = await this.listBundles(editId);
      const bundle = bundles.find((b) => b.versionCode === a.versionCode) ?? null;
      const code = String(a.versionCode);
      const onTrack = releases.find(
        (r) =>
          r.versionCodes.map(String).includes(code) &&
          (a.expectedStatus === undefined || r.status === a.expectedStatus),
      );
      if (onTrack) {
        return {
          state: 'present',
          status: onTrack.status,
          userFraction: onTrack.userFraction ?? null,
          bundleSha256: bundle?.sha256 ?? null,
        };
      }
      if (bundle) return { state: 'partial', bundleSha256: bundle.sha256 };
      return { state: 'absent' };
    } catch (err) {
      return unknownOf(err);
    } finally {
      await this.deleteEdit(editId);
    }
  }
}

function unknownOf(err: unknown): RemoteQuery {
  return {
    state: 'unknown',
    reason: (err as Error).message,
    ...(err instanceof PlayApiError ? { errorKind: err.kind } : {}),
  };
}

function errorSummary(text: string): string {
  try {
    const j = JSON.parse(text) as {
      error?: { message?: string; status?: string; errors?: { reason?: string }[] };
    };
    const reason = j.error?.errors?.[0]?.reason ?? j.error?.status ?? '';
    return `${reason ? `${reason}: ` : ''}${j.error?.message ?? ''}`.trim().slice(0, 500);
  } catch {
    return text.slice(0, 200);
  }
}
