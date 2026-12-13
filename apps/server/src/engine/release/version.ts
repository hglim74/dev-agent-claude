// 10 4절(FR-REL-2): 유형별 버전 파일 읽기·쓰기와 versionName·versionCode 규칙.
// 파일을 실행하지 않고 텍스트로만 읽고, 대상 값 줄만 바꾼다(다른 줄·주석·들여쓰기·줄바꿈은 그대로).

export type VersionFileType = 'flutter' | 'android' | 'node' | 'other';

/** 10 3절 */
export const VERSION_NAME_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
/** 10 4.2절 4항(상한은 "확인 필요") */
export const VERSION_CODE_MIN = 1;
export const VERSION_CODE_MAX = 2_100_000_000;

export function isValidVersionName(v: string): boolean {
  return VERSION_NAME_RE.test(v);
}

/** 현재 버전의 patch + 1. 읽을 수 없으면 null(빈 값) */
export function nextPatchVersion(current: string | null | undefined): string | null {
  if (!current || !VERSION_NAME_RE.test(current)) return null;
  const [maj, min, pat] = current.split('.').map(Number) as [number, number, number];
  return `${maj}.${min}.${pat + 1}`;
}

export function isValidVersionCode(n: unknown): n is number {
  return (
    Number.isInteger(n) && (n as number) >= VERSION_CODE_MIN && (n as number) <= VERSION_CODE_MAX
  );
}

/** 4.2절 1항: max(파일의 값, DB 최댓값, 원격 최댓값) + 1. 없는 값은 건너뛴다. */
export function suggestVersionCode(input: {
  fileValue?: number | null;
  dbMax?: number | null;
  remoteMax?: number | null;
}): number {
  const vals = [input.fileValue, input.dbMax, input.remoteMax].filter(
    (v): v is number => typeof v === 'number' && Number.isFinite(v),
  );
  return (vals.length > 0 ? Math.max(...vals) : 0) + 1;
}

export type VersionCodeCheck =
  { ok: true } | { ok: false; code: 'out_of_range' | 'version_code_too_low'; message: string };

/**
 * 4.2절 2~4항. `remoteMax`가 null이면(조회 불가) 원격 비교는 건너뛴다.
 * `google_play`가 아니면 원격 비교를 하지 않는다.
 */
export function checkVersionCode(
  code: number,
  opts: { target: 'google_play' | 'none'; remoteMax: number | null },
): VersionCodeCheck {
  if (!isValidVersionCode(code)) {
    return {
      ok: false,
      code: 'out_of_range',
      message: `versionCode는 ${VERSION_CODE_MIN}~${VERSION_CODE_MAX} 사이의 정수여야 합니다.`,
    };
  }
  if (opts.target === 'google_play' && opts.remoteMax !== null && code <= opts.remoteMax) {
    return {
      ok: false,
      code: 'version_code_too_low',
      message: `versionCode ${code}은(는) 원격 최댓값 ${opts.remoteMax} 이하입니다. 한 번 올린 값은 다시 쓸 수 없습니다.`,
    };
  }
  return { ok: true };
}

// ───────── 버전 파일 ─────────

export interface VersionRead {
  versionName: string;
  /** `other`·`node`는 null */
  versionCode: number | null;
}

export type VersionFileError = {
  ok: false;
  message: string;
};

/** 대상 값이 0개·2개 이상이거나 리터럴이 아닐 때의 안내(10 4.1절) */
const LITERAL_HINT = '버전 파일에 리터럴 값을 두거나 `deploy.versionFile`을 고치세요';

function fail(detail: string): VersionFileError {
  return { ok: false, message: `${detail}. ${LITERAL_HINT}` };
}

interface Edit {
  start: number;
  end: number;
}

/** 파일 전체 텍스트에서 바꿀 구간(들)과 읽은 값 */
interface Located {
  read: VersionRead;
  /** 시작 오프셋 오름차순 */
  edits: { range: Edit; make: (name: string, code: number | null) => string }[];
}

type Locate = { ok: true; found: Located } | VersionFileError;

// ── flutter: pubspec.yaml 최상위 `version: <name>+<code>` 1줄 ──
const PUBSPEC_RE = /^version:[ \t]*([^\s#+]+)(?:\+(\d+))?[ \t]*(#[^\r\n]*)?$/gm;

function locateFlutter(text: string): Locate {
  const hits = [...text.matchAll(PUBSPEC_RE)];
  if (hits.length !== 1) return fail(`pubspec.yaml의 최상위 version 줄이 ${hits.length}개입니다`);
  const m = hits[0] as RegExpMatchArray;
  const name = m[1] as string;
  if (m[2] === undefined) return fail('pubspec.yaml의 version에 `+<versionCode>`가 없습니다');
  const start = m.index as number;
  const comment = m[3] ? ` ${m[3]}` : '';
  return {
    ok: true,
    found: {
      read: { versionName: name, versionCode: Number(m[2]) },
      edits: [
        {
          range: { start, end: start + m[0].length },
          make: (n, c) => `version: ${n}+${c as number}${comment}`,
        },
      ],
    },
  };
}

// ── android: defaultConfig의 versionName·versionCode 리터럴 ──
const DEFAULT_CONFIG_RE = /\bdefaultConfig\b[^{]*\{/g;

function blockSpan(text: string, openBrace: number): Edit | null {
  let depth = 0;
  for (let i = openBrace; i < text.length; i++) {
    const ch = text[i];
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return { start: openBrace + 1, end: i };
    }
  }
  return null;
}

function locateAndroid(text: string): Locate {
  const blocks = [...text.matchAll(DEFAULT_CONFIG_RE)];
  if (blocks.length !== 1) return fail(`defaultConfig 블록이 ${blocks.length}개입니다`);
  const open = (blocks[0] as RegExpMatchArray).index as number;
  const braceAt = text.indexOf('{', open);
  const span = blockSpan(text, braceAt);
  if (!span) return fail('defaultConfig 블록이 닫히지 않았습니다');
  const body = text.slice(span.start, span.end);
  // 줄 주석은 제외하고 찾는다(주석 안의 값은 대상이 아니다).
  const stripLine = (s: string): string => s.replace(/\/\/[^\r\n]*/g, (c) => ' '.repeat(c.length));
  const scan = stripLine(body);
  const codeAny = [...scan.matchAll(/\bversionCode\b/g)];
  const nameAny = [...scan.matchAll(/\bversionName\b/g)];
  const codeLit = [...scan.matchAll(/\bversionCode(\s*=\s*|\s+)(\d+)(?![\w.])/g)];
  const nameLit = [...scan.matchAll(/\bversionName(\s*=\s*|\s+)(["'])([^"'\r\n]*)\2/g)];
  if (codeAny.length !== 1 || codeLit.length !== 1)
    return fail(`versionCode 리터럴이 ${codeLit.length}개(전체 언급 ${codeAny.length}개)입니다`);
  if (nameAny.length !== 1 || nameLit.length !== 1)
    return fail(`versionName 리터럴이 ${nameLit.length}개(전체 언급 ${nameAny.length}개)입니다`);
  const c = codeLit[0] as RegExpMatchArray;
  const n = nameLit[0] as RegExpMatchArray;
  const base = span.start;
  const cStart = base + (c.index as number);
  const nStart = base + (n.index as number);
  const cSep = c[1] as string;
  const nSep = n[1] as string;
  const quote = n[2] as string;
  const mk = (
    s: number,
    len: number,
    f: (name: string, code: number | null) => string,
  ): Located['edits'][number] => ({ range: { start: s, end: s + len }, make: f });
  const edits = [
    mk(cStart, c[0].length, (_n, code) => `versionCode${cSep}${code as number}`),
    mk(nStart, n[0].length, (name) => `versionName${nSep}${quote}${name}${quote}`),
  ].sort((a, b) => a.range.start - b.range.start);
  return {
    ok: true,
    found: { read: { versionName: n[3] as string, versionCode: Number(c[2]) }, edits },
  };
}

// ── node: package.json(+package-lock.json) 최상위 version ──

/** 최소 JSON 스캐너: 경로의 문자열 값 구간(따옴표 포함)을 찾는다. 없거나 문자열이 아니면 null. */
export function findJsonStringSpan(text: string, pathKeys: readonly string[]): Edit | null {
  let i = 0;
  const ws = (): void => {
    while (i < text.length && /\s/.test(text[i] as string)) i++;
  };
  const str = (): { value: string; span: Edit } | null => {
    if (text[i] !== '"') return null;
    const start = i++;
    let out = '';
    while (i < text.length && text[i] !== '"') {
      if (text[i] === '\\') {
        out += text[i + 1] ?? '';
        i += 2;
      } else out += text[i++];
    }
    if (i >= text.length) return null;
    i++;
    return { value: out, span: { start, end: i } };
  };
  const skipValue = (): boolean => {
    ws();
    const ch = text[i];
    if (ch === '"') return str() !== null;
    if (ch === '{' || ch === '[') {
      let depth = 0;
      for (; i < text.length; i++) {
        const c = text[i];
        if (c === '"') {
          if (!str()) return false;
          i--;
        } else if (c === '{' || c === '[') depth++;
        else if (c === '}' || c === ']') {
          depth--;
          if (depth === 0) {
            i++;
            return true;
          }
        }
      }
      return false;
    }
    while (i < text.length && !/[,}\]\s]/.test(text[i] as string)) i++;
    return true;
  };
  const walk = (keys: readonly string[]): Edit | null => {
    ws();
    if (text[i] !== '{') return null;
    i++;
    const [want, ...rest] = keys;
    for (;;) {
      ws();
      if (text[i] === '}') return null;
      const k = str();
      if (!k) return null;
      ws();
      if (text[i] !== ':') return null;
      i++;
      ws();
      if (k.value === want) {
        if (rest.length === 0) {
          const v = str();
          return v ? v.span : null;
        }
        return walk(rest);
      }
      if (!skipValue()) return null;
      ws();
      if (text[i] === ',') i++;
    }
  };
  return walk(pathKeys);
}

function locateNode(text: string): Locate {
  try {
    JSON.parse(text);
  } catch {
    return fail('package.json을 읽을 수 없습니다');
  }
  const span = findJsonStringSpan(text, ['version']);
  if (!span) return fail('package.json의 최상위 version 문자열이 없습니다');
  const name = JSON.parse(text.slice(span.start, span.end)) as string;
  return {
    ok: true,
    found: {
      read: { versionName: name, versionCode: null },
      edits: [{ range: span, make: (n) => JSON.stringify(n) }],
    },
  };
}

// ── other: 첫 줄이 버전 값 하나 ──
function locateOther(text: string): Locate {
  const m = /^[^\r\n]*/.exec(text) as RegExpExecArray;
  const v = m[0].trim();
  if (!v || /\s/.test(v)) return fail('첫 줄이 버전 값 하나가 아닙니다');
  const lead = m[0].length - m[0].trimStart().length;
  return {
    ok: true,
    found: {
      read: { versionName: v, versionCode: null },
      edits: [{ range: { start: lead, end: lead + v.length }, make: (n) => n }],
    },
  };
}

function locate(type: VersionFileType, text: string): Locate {
  switch (type) {
    case 'flutter':
      return locateFlutter(text);
    case 'android':
      return locateAndroid(text);
    case 'node':
      return locateNode(text);
    case 'other':
      return locateOther(text);
  }
}

export type ReadResult = ({ ok: true } & VersionRead) | VersionFileError;

/** 버전 파일 텍스트에서 현재 값을 읽는다. */
export function readVersionText(type: VersionFileType, text: string): ReadResult {
  const r = locate(type, text);
  return r.ok ? { ok: true, ...r.found.read } : r;
}

export type ApplyResult = { ok: true; text: string; changed: boolean } | VersionFileError;

/** 목표 값으로 바꾼 새 텍스트. 이미 목표 값이면 `changed=false`(10 4.3절). */
export function applyVersionText(
  type: VersionFileType,
  text: string,
  target: { versionName: string; versionCode: number | null },
): ApplyResult {
  const r = locate(type, text);
  if (!r.ok) return r;
  if (
    (type === 'flutter' || type === 'android') &&
    (target.versionCode === null || !isValidVersionCode(target.versionCode))
  ) {
    return { ok: false, message: 'versionCode가 필요합니다' };
  }
  const same =
    r.found.read.versionName === target.versionName &&
    (target.versionCode === null || r.found.read.versionCode === target.versionCode);
  if (same) return { ok: true, text, changed: false };
  let out = '';
  let pos = 0;
  for (const e of r.found.edits) {
    out += text.slice(pos, e.range.start) + e.make(target.versionName, target.versionCode);
    pos = e.range.end;
  }
  out += text.slice(pos);
  return { ok: true, text: out, changed: out !== text };
}

/** `package-lock.json` 루트 버전(`version`, `packages[""].version`)을 함께 바꾼다. 없는 값은 건너뛴다. */
export function applyLockfileVersion(text: string, versionName: string): string {
  try {
    JSON.parse(text);
  } catch {
    return text;
  }
  const spans = [
    findJsonStringSpan(text, ['version']),
    findJsonStringSpan(text, ['packages', '', 'version']),
  ]
    .filter((s): s is Edit => s !== null)
    .sort((a, b) => b.start - a.start);
  let out = text;
  for (const s of spans)
    out = out.slice(0, s.start) + JSON.stringify(versionName) + out.slice(s.end);
  return out;
}

/** 유형별 기본 버전 파일(`deploy.versionFile`이 비었을 때). `other`는 파일이 없을 수 있다. */
export function defaultVersionFile(type: VersionFileType): string | null {
  switch (type) {
    case 'flutter':
      return 'pubspec.yaml';
    case 'android':
      return 'app/build.gradle.kts';
    case 'node':
      return 'package.json';
    case 'other':
      return null;
  }
}
