import { createHash } from 'node:crypto';

// 21 4.2절: 오류 지문 = SHA-256(감지 종류 + 오류 클래스 + 정규화 메시지 + 서버 코드의 상위 스택 3개(파일:함수, 줄 번호 제외)).
// DET-5는 `메서드 + 경로 템플릿 + 최다 오류 클래스`를 쓴다. 정규화는 숫자·ULID·해시·절대 경로·따옴표 안 값을 `?`로 바꾼다.

const ULID_RE = /\b[0-9A-HJKMNP-TV-Z]{26}\b/g;
const HEX_RE = /\b[0-9a-f]{8,}\b/gi;
const ABS_PATH_RE = /(?:[A-Za-z]:)?(?:\/[\w.@+~-]+){2,}\/?/g;
const QUOTED_RE = /"[^"\n]*"|'[^'\n]*'|`[^`\n]*`/g;
const NUMBER_RE = /\d+(?:\.\d+)*/g;

/** 메시지에서 값이 달라도 같은 오류인 부분을 `?`로 바꾼다. 순서가 중요하다(따옴표 → 경로 → ULID → 해시 → 숫자). */
export function normalizeMessage(message: string): string {
  return message
    .replace(QUOTED_RE, '?')
    .replace(ABS_PATH_RE, '?')
    .replace(ULID_RE, '?')
    .replace(HEX_RE, '?')
    .replace(NUMBER_RE, '?')
    .replace(/\s+/g, ' ')
    .trim();
}

export interface StackFrame {
  /** `apps/server/src/` 아래 상대 경로(줄·열 번호 없음) */
  file: string;
  fn: string;
}

const FRAME_RE = /^\s*at\s+(?:(.+?)\s+\()?(.+?):\d+(?::\d+)?\)?\s*$/;
const SERVER_SRC_RE = /(?:^|\/)(?:apps\/server\/)?src\/(.+)$/;

/** 스택에서 서버 코드(`…/src/…`, `node_modules`·`node:` 제외)의 프레임을 위에서부터 `limit`개 뽑는다. */
export function serverFrames(stack: string | undefined, limit = 3): StackFrame[] {
  if (!stack) return [];
  const out: StackFrame[] = [];
  for (const line of stack.split('\n')) {
    const m = FRAME_RE.exec(line);
    if (!m) continue;
    const rawFile = m[2]!.replace(/^file:\/\//, '');
    if (rawFile.startsWith('node:') || rawFile.includes('node_modules')) continue;
    const s = SERVER_SRC_RE.exec(rawFile);
    if (!s) continue;
    const file = s[1]!.replace(/\.(?:ts|js|mjs)$/, '');
    out.push({ file, fn: (m[1] ?? '<anonymous>').replace(/^async\s+/, '') });
    if (out.length >= limit) break;
  }
  return out;
}

export interface FingerprintInput {
  detector: string;
  errorClass: string;
  message: string;
  stack?: string | undefined;
}

const sha = (s: string): string => createHash('sha256').update(s).digest('hex');

export function computeFingerprint(i: FingerprintInput): string {
  const frames = serverFrames(i.stack, 3)
    .map((f) => `${f.file}:${f.fn}`)
    .join('|');
  return sha([i.detector, i.errorClass, normalizeMessage(i.message), frames].join('\u0000'));
}

/** DET-5의 지문: 메서드 + 경로 템플릿 + 최다 오류 클래스 */
export function computeRouteFingerprint(
  method: string,
  routeTemplate: string,
  topErrorClass: string,
): string {
  return sha(['DET-5', method.toUpperCase(), routeTemplate, topErrorClass].join('\u0000'));
}

/** 스택의 최상위 서버 프레임 파일(`src/` 아래 상대 경로, 확장자 없음). 서버 코드가 없으면 null */
export function topServerFile(stack: string | undefined): string | null {
  return serverFrames(stack, 1)[0]?.file ?? null;
}
