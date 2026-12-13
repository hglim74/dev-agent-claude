import type { SpecDocumentCategory } from './types.js';

// 12 8.1절: 조회 가능한 경로는 `spec/`, `docs/install.md`, `docs/usage.md`, `decisions.md`뿐이다(SEC-23).

export const SPEC_PATHSPECS = ['spec', 'docs/install.md', 'docs/usage.md', 'decisions.md'] as const;
export const MAX_SPEC_FILE_BYTES = 1024 * 1024;

const GUIDE_PATHS = new Set(['docs/install.md', 'docs/usage.md']);

/** 허용 경로면 정규화된 경로, 아니면 null. `..`·절대 경로·역슬래시·제어 문자는 거부한다. */
export function normalizeSpecPath(raw: string): string | null {
  if (raw.length === 0 || raw.length > 1024) return null;
  // eslint-disable-next-line no-control-regex -- 제어 문자 거부
  if (/[\u0000-\u001f\\]/.test(raw)) return null;
  if (raw.startsWith('/') || raw.endsWith('/')) return null;
  const parts = raw.split('/');
  if (parts.some((p) => p === '' || p === '.' || p === '..')) return null;
  const p = parts.join('/');
  if (p === 'decisions.md' || GUIDE_PATHS.has(p)) return p;
  if (p.startsWith('spec/') && p.length > 'spec/'.length) return p;
  return null;
}

export function categoryOf(path: string): SpecDocumentCategory {
  if (path === 'decisions.md') return 'decisions';
  if (GUIDE_PATHS.has(path)) return 'guide';
  if (!path.endsWith('.md')) return 'asset';
  return path === 'spec/README.md' ? 'index' : 'spec';
}

/** 지금 관리 대상 경로인지(트리에 넣을지). `spec/` 아래 모든 파일과 가이드·결정 기록 */
export const isManagedPath = (path: string): boolean => normalizeSpecPath(path) !== null;

/** 본문의 앞 5줄 안에 `> 문서 상태: 폐기` 줄이 있으면 폐기(06 8.1절) */
export function hasDeprecatedMarker(content: string): boolean {
  return content
    .split('\n', 5)
    .some((l) => /^>\s*문서\s*상태\s*[:：]\s*폐기\s*$/.test(l.replace(/\r$/, '')));
}

/** 첫 번째 `#` 제목(코드 블록 안은 제외). 없으면 null */
export function firstHeading(content: string): string | null {
  let fence = false;
  for (const raw of content.split('\n')) {
    const line = raw.replace(/\r$/, '');
    if (/^\s{0,3}(```|~~~)/.test(line)) fence = !fence;
    if (fence) continue;
    const m = /^#\s+(.+?)\s*#*\s*$/.exec(line);
    if (m) return (m[1] as string).trim();
  }
  return null;
}
