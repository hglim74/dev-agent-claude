// SEC-32: 비밀값 마스킹. run 로그·명령 로그·서버 로그·코멘트·SSE·알림·감사 로그에 쓰기 "전에" `***`로 바꾼다.
// 14 2.4절: 마스킹 중 오류가 나면 그 줄을 `[마스킹 실패로 생략]`으로 바꾸고 원문은 쓰지 않는다.

export const MASK = '***';
export const MASK_FAILED = '[마스킹 실패로 생략]';

/** 서버가 아는 비밀값 중 원문 일치로 가리는 최소 길이(SEC-32 ①) */
export const MIN_KNOWN_SECRET_LENGTH = 8;

const PEM_BLOCK = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g;
const PEM_OPEN = /-----BEGIN [A-Z ]*PRIVATE KEY-----/;
const PEM_OPEN_G = /-----BEGIN [A-Z ]*PRIVATE KEY-----/g;
const PEM_END = /-----END [A-Z ]*PRIVATE KEY-----/;

/** SEC-32 ②의 패턴(개인키 블록과 URL 자격 증명은 별도 처리) */
const TOKEN_PATTERNS: readonly RegExp[] = [
  /gh[pousr]_[A-Za-z0-9]{20,}/g,
  /github_pat_[A-Za-z0-9_]{20,}/g,
  /xox[abprs]-[A-Za-z0-9-]{10,}/g,
  /sk-ant-[A-Za-z0-9_-]{20,}/g,
  /AIza[0-9A-Za-z_-]{35}/g,
  /ya29\.[0-9A-Za-z_-]+/g,
  /https:\/\/hooks\.slack\.com\/services\/\S+/g,
  /Bearer\s+[A-Za-z0-9._~+/=-]{20,}/g,
];

/** `://사용자:암호@` */
const URL_CREDENTIALS = /(:\/\/)[^\s/@:]+:[^\s/@]+@/g;

/** 요청·로그 객체에서 키 이름만으로 값을 지우는 대상(SEC-32 마지막 문장, 14 2.4절) */
const REDACTED_KEYS = new Set([
  'authorization',
  'cookie',
  'set-cookie',
  'x-csrf-token',
  'password',
  'totp',
  'totpcode',
]);

function variantsOf(secret: string): string[] {
  const out = new Set<string>([secret]);
  const json = JSON.stringify(secret).slice(1, -1);
  out.add(json);
  out.add(encodeURIComponent(secret));
  return [...out].filter((v) => v.length >= MIN_KNOWN_SECRET_LENGTH);
}

/** 서버가 아는 비밀값 목록과 SEC-32 마스킹 규칙 */
export class Masker {
  private readonly known = new Set<string>();
  private sorted: string[] | null = null;

  constructor(secrets: Iterable<string> = []) {
    for (const s of secrets) this.addSecret(s);
  }

  /** 8자 미만은 무시한다(SEC-32 ①). */
  addSecret(secret: string | undefined | null): void {
    if (typeof secret !== 'string' || secret.length < MIN_KNOWN_SECRET_LENGTH) return;
    for (const v of variantsOf(secret)) this.known.add(v);
    this.sorted = null;
  }

  removeSecret(secret: string): void {
    for (const v of variantsOf(secret)) this.known.delete(v);
    this.sorted = null;
  }

  get knownCount(): number {
    return this.known.size;
  }

  /** 알려진 비밀값 중 가장 긴 길이(스트림 마스커의 보류 구간 계산용) */
  get longestKnown(): number {
    let n = 0;
    for (const s of this.known) n = Math.max(n, s.length);
    return n;
  }

  private knownSorted(): string[] {
    this.sorted ??= [...this.known].sort((a, b) => b.length - a.length);
    return this.sorted;
  }

  /** 문자열 전체를 마스킹한다. 예외가 나면 호출자가 `maskSafe`로 대체 문구를 쓴다. */
  mask(text: string): string {
    if (text === '') return text;
    let out = text;
    for (const secret of this.knownSorted()) {
      if (out.includes(secret)) out = out.split(secret).join(MASK);
    }
    out = out.replace(PEM_BLOCK, MASK);
    // 끝 표시가 없는 개인키 블록(잘린 출력)은 BEGIN부터 끝까지 가린다.
    const open = out.search(PEM_OPEN);
    if (open >= 0) out = out.slice(0, open) + MASK;
    for (const re of TOKEN_PATTERNS) out = out.replace(re, MASK);
    out = out.replace(URL_CREDENTIALS, `$1${MASK}@`);
    return out;
  }

  /** 마스킹 중 오류가 나면 원문 대신 `[마스킹 실패로 생략]`을 돌려준다. */
  maskSafe(text: string): string {
    try {
      return this.mask(text);
    } catch {
      return MASK_FAILED;
    }
  }

  /** 객체·배열을 깊게 돌며 문자열을 마스킹한 사본을 만든다. 민감 키의 값은 통째로 지운다. */
  maskValue<T>(value: T): T {
    return this.walk(value, new WeakSet<object>(), 0) as T;
  }

  private walk(value: unknown, seen: WeakSet<object>, depth: number): unknown {
    if (typeof value === 'string') return this.mask(value);
    if (value === null || typeof value !== 'object') return value;
    if (depth > 20 || seen.has(value)) return '[생략]';
    seen.add(value);
    if (Array.isArray(value)) return value.map((v) => this.walk(v, seen, depth + 1));
    if (value instanceof Error) {
      return {
        type: value.name,
        message: this.mask(value.message),
        stack: value.stack === undefined ? undefined : this.mask(value.stack),
      };
    }
    if (Buffer.isBuffer(value)) return '[바이너리]';
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = REDACTED_KEYS.has(k.toLowerCase()) ? MASK : this.walk(v, seen, depth + 1);
    }
    return out;
  }

  createStreamMasker(opts: StreamMaskerOptions = {}): StreamMasker {
    return new StreamMasker(this, opts);
  }
}

export interface StreamMaskerOptions {
  /** 줄바꿈 없이 이어지는 한 줄의 최대 길이. 넘으면 끝부분을 남기고 앞부분을 먼저 내보낸다. */
  maxLineChars?: number;
  /** 긴 줄을 먼저 내보낼 때 뒤에 남겨 둘 글자 수(토큰이 경계에 걸리는 것을 막음) */
  holdbackChars?: number;
}

/** BEGIN은 있는데 같은 줄에 END가 없는 개인키 블록의 시작 위치. 없으면 -1 */
function openPemIndex(line: string): number {
  PEM_OPEN_G.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = PEM_OPEN_G.exec(line)) !== null) {
    if (!PEM_END.test(line.slice(m.index + m[0].length))) return m.index;
  }
  return -1;
}

/**
 * 청크로 들어오는 출력을 줄 단위로 마스킹한다(14 2.4절). 줄바꿈이 나오기 전까지는 보류하므로
 * 청크 경계에 걸친 토큰도 가려진다. 여러 줄 개인키 블록은 `***` 1줄로 바꾸고 END까지 버린다.
 */
export class StreamMasker {
  private buf = '';
  private inPem = false;
  private readonly maxLine: number;
  private readonly holdback: number;

  constructor(
    private readonly masker: Masker,
    opts: StreamMaskerOptions,
  ) {
    this.maxLine = opts.maxLineChars ?? 64 * 1024;
    this.holdback = opts.holdbackChars ?? 4096;
  }

  get inPrivateKeyBlock(): boolean {
    return this.inPem;
  }

  write(chunk: string): string {
    this.buf += chunk;
    let out = '';
    for (;;) {
      const idx = this.buf.indexOf('\n');
      if (idx < 0) break;
      const line = this.buf.slice(0, idx);
      this.buf = this.buf.slice(idx + 1);
      out += this.line(line, '\n');
    }
    if (this.buf.length > this.maxLine) {
      if (this.inPem) {
        this.buf = this.buf.slice(-128);
      } else {
        const keep = Math.max(this.holdback, this.masker.longestKnown);
        const cut = Math.max(0, this.buf.length - keep);
        out += this.safe(this.buf.slice(0, cut));
        this.buf = this.buf.slice(cut);
      }
    }
    return out;
  }

  /** 입력 끝. 남은 불완전한 줄을 마스킹해 내보낸다. */
  flush(): string {
    const rest = this.buf;
    this.buf = '';
    const out = this.inPem ? '' : rest === '' ? '' : this.safe(rest);
    this.inPem = false;
    return out;
  }

  private safe(text: string): string {
    return this.masker.maskSafe(text);
  }

  private line(line: string, eol: string): string {
    try {
      if (this.inPem) {
        const m = PEM_END.exec(line);
        if (!m) return '';
        this.inPem = false;
        const rest = line.slice(m.index + m[0].length);
        return rest.trim() === '' ? '' : this.masker.mask(rest) + eol;
      }
      const open = openPemIndex(line);
      if (open >= 0) {
        this.inPem = true;
        return this.masker.mask(line.slice(0, open)) + MASK + eol;
      }
      return this.masker.mask(line) + eol;
    } catch {
      this.inPem = false;
      return MASK_FAILED + eol;
    }
  }
}
