import { normalizeSpecPath } from './paths.js';

// 06 4.2절·SEC(ST-2): Markdown을 안전한 HTML로 바꾼다. 원시 HTML은 실행하지 않고 문자로 표시하며,
// `javascript:`·`data:` 등 위험한 링크와 외부 이미지는 막는다. Mermaid는 원본 코드 블록으로 내보내
// 화면이 `securityLevel: strict`로 그린다. 외부 라이브러리 없이 필요한 문법(GFM 표·체크리스트·코드)만 지원한다.

export interface TocEntry {
  level: number;
  text: string;
  id: string;
}

export interface RenderResult {
  html: string;
  toc: TocEntry[];
  /** 대상이 없는 상대 링크·경로 표기 */
  brokenLinks: string[];
  mermaidBlocks: number;
  blockedImages: number;
}

export interface RenderOptions {
  /** 현재 문서 경로(상대 링크 해석 기준) */
  docPath: string;
  /** 같은 ref에 그 경로가 있는지 */
  exists(path: string): boolean;
}

const ESC: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};
export const escapeHtml = (s: string): string => s.replace(/[&<>"']/g, (c) => ESC[c] as string);

const slugify = (s: string): string => {
  const base = s
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, '')
    .trim()
    .replace(/\s+/g, '-');
  return base === '' ? 'section' : base;
};

/** `base`가 속한 폴더 기준으로 상대 경로를 풀어 정규화한다. 폴더 밖으로 나가면 null */
export function resolveRelative(base: string, rel: string): string | null {
  const stack = base.split('/').slice(0, -1);
  for (const part of rel.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') {
      if (stack.length === 0) return null;
      stack.pop();
    } else stack.push(part);
  }
  return stack.join('/');
}

type UrlKind =
  | { kind: 'external'; url: string }
  | { kind: 'internal'; path: string; hash: string }
  | { kind: 'denied' };

/** 링크·이미지 주소 판정. 허용 스킴은 http·https·mailto(링크만)이고 상대 경로는 관리 대상 경로만 통과한다. */
export function classifyUrl(raw: string, docPath: string): UrlKind {
  const url = raw.trim();
  // 공백·제어 문자를 지운 뒤 스킴을 본다(`java\tscript:` 우회 차단)
  // eslint-disable-next-line no-control-regex
  const compact = url.replace(/[\u0000- ]/g, '');
  const scheme = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(compact);
  if (scheme) {
    const s = (scheme[1] as string).toLowerCase();
    return s === 'http' || s === 'https' || s === 'mailto'
      ? { kind: 'external', url: compact }
      : { kind: 'denied' };
  }
  if (compact.startsWith('//')) return { kind: 'external', url: `https:${compact}` };
  const hashAt = url.indexOf('#');
  const pathPart = hashAt >= 0 ? url.slice(0, hashAt) : url;
  const hash = hashAt >= 0 ? url.slice(hashAt + 1) : '';
  if (pathPart === '') return { kind: 'internal', path: docPath, hash };
  const resolved = resolveRelative(docPath, pathPart.split('?')[0] as string);
  const norm = resolved === null ? null : normalizeSpecPath(resolved);
  return norm === null ? { kind: 'denied' } : { kind: 'internal', path: norm, hash };
}

interface Ctx {
  o: RenderOptions;
  broken: Set<string>;
  blockedImages: number;
}

function link(ctx: Ctx, text: string, rawUrl: string): string {
  const u = classifyUrl(rawUrl, ctx.o.docPath);
  if (u.kind === 'denied') {
    ctx.broken.add(rawUrl.trim());
    return `<span class="broken-link" title="${escapeHtml(rawUrl)}">${text}</span>`;
  }
  if (u.kind === 'external') {
    return `<a href="${escapeHtml(u.url)}" rel="noopener noreferrer nofollow" target="_blank">${text}</a>`;
  }
  if (ctx.o.exists(u.path)) {
    return `<a href="#" data-spec-path="${escapeHtml(u.path)}"${u.hash ? ` data-hash="${escapeHtml(u.hash)}"` : ''}>${text}</a>`;
  }
  ctx.broken.add(u.path);
  return `<span class="broken-link" title="${escapeHtml(u.path)}">${text}</span>`;
}

function image(ctx: Ctx, alt: string, rawUrl: string): string {
  const u = classifyUrl(rawUrl, ctx.o.docPath);
  if (u.kind === 'internal' && ctx.o.exists(u.path)) {
    return `<img alt="${escapeHtml(alt)}" data-spec-path="${escapeHtml(u.path)}" loading="lazy">`;
  }
  ctx.blockedImages += u.kind === 'internal' ? 0 : 1;
  if (u.kind === 'internal') ctx.broken.add(u.path);
  return `<span class="blocked-image">[${u.kind === 'internal' ? '이미지 없음' : '외부 이미지 차단'}${alt ? `: ${escapeHtml(alt)}` : ''}]</span>`;
}

/** 줄 안(inline) 변환. 입력은 항상 먼저 escape하므로 어떤 원시 HTML도 태그가 되지 않는다. */
function inline(ctx: Ctx, src: string): string {
  const slots: string[] = [];
  const stash = (html: string): string => {
    slots.push(html);
    return `\u0000${slots.length - 1}\u0000`;
  };
  let s = src;
  // 코드 span: 내용은 escape만. `spec/...md` 경로 표기는 뷰어 링크가 된다.
  s = s.replace(/(`+)([^`]|[^`][\s\S]*?[^`])\1(?!`)/g, (_m, _q: string, code: string) => {
    const t = code.trim();
    const p = /^spec\/[^\s]+\.md$/.test(t) ? normalizeSpecPath(t) : null;
    if (p) {
      // 코드 span의 `spec/...` 표기는 저장소 루트 기준 경로다
      const codeHtml = `<code>${escapeHtml(t)}</code>`;
      if (ctx.o.exists(p)) return stash(`<a href="#" data-spec-path="${escapeHtml(p)}">${codeHtml}</a>`);
      ctx.broken.add(p);
      return stash(`<span class="broken-link" title="${escapeHtml(p)}">${codeHtml}</span>`);
    }
    return stash(`<code>${escapeHtml(code)}</code>`);
  });
  // 이미지·링크(대괄호 안 내용은 다시 inline 처리)
  s = s.replace(/!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g, (_m, alt: string, url: string) =>
    stash(image(ctx, alt, url)),
  );
  s = s.replace(/\[([^\]]+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g, (_m, text: string, url: string) =>
    stash(link(ctx, inline(ctx, text), url)),
  );
  s = escapeHtml(s)
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/__([^_]+)__/g, '<strong>$1</strong>')
    .replace(/(^|[^*\w])\*([^*\s][^*]*?)\*(?!\w)/g, '$1<em>$2</em>')
    .replace(/(^|[^_\w])_([^_\s][^_]*?)_(?!\w)/g, '$1<em>$2</em>')
    .replace(/~~([^~]+)~~/g, '<del>$1</del>');
  // eslint-disable-next-line no-control-regex
  return s.replace(/\u0000(\d+)\u0000/g, (_m, i: string) => slots[Number(i)] as string);
}

const isTableSep = (l: string): boolean => /^\s*\|?\s*:?-{1,}:?\s*(\|\s*:?-{1,}:?\s*)*\|?\s*$/.test(l) && l.includes('-');
const splitRow = (l: string): string[] => {
  let t = l.trim();
  if (t.startsWith('|')) t = t.slice(1);
  if (t.endsWith('|') && !t.endsWith('\\|')) t = t.slice(0, -1);
  return t.split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, '|'));
};

const LIST_RE = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;

export function renderMarkdown(source: string, o: RenderOptions): RenderResult {
  const ctx: Ctx = { o, broken: new Set(), blockedImages: 0 };
  const toc: TocEntry[] = [];
  const usedIds = new Map<string, number>();
  let mermaid = 0;
  const lines = source.replace(/\r\n?/g, '\n').split('\n');
  const html: string[] = [];

  const uniqueId = (text: string): string => {
    const base = slugify(text);
    const n = usedIds.get(base) ?? 0;
    usedIds.set(base, n + 1);
    return n === 0 ? base : `${base}-${n}`;
  };

  const renderList = (start: number): number => {
    const first = LIST_RE.exec(lines[start] as string) as RegExpExecArray;
    const baseIndent = (first[1] as string).length;
    const ordered = /\d/.test(first[2] as string);
    const items: string[] = [];
    let i = start;
    while (i < lines.length) {
      const m = LIST_RE.exec(lines[i] as string);
      if (!m || (m[1] as string).length < baseIndent) break;
      if ((m[1] as string).length > baseIndent) break;
      if (/\d/.test(m[2] as string) !== ordered) break;
      let text = m[3] as string;
      i++;
      let nested = '';
      while (i < lines.length) {
        const nm = LIST_RE.exec(lines[i] as string);
        if (nm && (nm[1] as string).length > baseIndent) {
          i = renderList(i);
          nested += html.pop() as string; // 안쪽 목록은 이 항목 안에 넣는다
        } else if (/^\s+\S/.test(lines[i] as string) && !nm) {
          text += ` ${(lines[i] as string).trim()}`;
          i++;
        } else break;
      }
      const task = /^\[([ xX])\]\s+(.*)$/.exec(text);
      const body = task
        ? `<input type="checkbox" disabled${task[1] !== ' ' ? ' checked' : ''}> ${inline(ctx, task[2] as string)}`
        : inline(ctx, text);
      items.push(`<li${task ? ' class="task"' : ''}>${body}${nested}</li>`);
    }
    const tag = ordered ? 'ol' : 'ul';
    html.push(`<${tag}>${items.join('')}</${tag}>`);
    return i;
  };

  let i = 0;
  while (i < lines.length) {
    const line = lines[i] as string;
    if (line.trim() === '') {
      i++;
      continue;
    }
    const fence = /^\s{0,3}(```+|~~~+)\s*([^\s`]*)[^`]*$/.exec(line);
    if (fence) {
      const mark = fence[1] as string;
      const lang = (fence[2] as string).toLowerCase();
      const body: string[] = [];
      i++;
      while (i < lines.length && !(lines[i] as string).trim().startsWith(mark)) body.push(lines[i++] as string);
      i++; // 닫는 줄
      const code = escapeHtml(body.join('\n'));
      if (lang === 'mermaid') {
        mermaid++;
        html.push(`<pre class="mermaid-source" data-mermaid="true"><code class="language-mermaid">${code}</code></pre>`);
      } else {
        const cls = /^[a-z0-9_+-]{1,20}$/.test(lang) ? ` class="language-${lang}"` : '';
        html.push(`<pre><code${cls}>${code}</code></pre>`);
      }
      continue;
    }
    const h = /^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    if (h) {
      const level = (h[1] as string).length;
      const text = h[2] as string;
      const id = uniqueId(text.replace(/[`*_~]/g, ''));
      toc.push({ level, text: text.replace(/[`*_~]/g, ''), id });
      html.push(`<h${level} id="${escapeHtml(id)}">${inline(ctx, text)}</h${level}>`);
      i++;
      continue;
    }
    if (/^\s{0,3}([-*_])(\s*\1){2,}\s*$/.test(line)) {
      html.push('<hr>');
      i++;
      continue;
    }
    if (/^\s{0,3}>/.test(line)) {
      const q: string[] = [];
      while (i < lines.length && /^\s{0,3}>/.test(lines[i] as string)) {
        q.push((lines[i] as string).replace(/^\s{0,3}>\s?/, ''));
        i++;
      }
      html.push(`<blockquote>${q.map((x) => inline(ctx, x)).join('<br>')}</blockquote>`);
      continue;
    }
    if (i + 1 < lines.length && line.includes('|') && isTableSep(lines[i + 1] as string)) {
      const head = splitRow(line);
      const aligns = splitRow(lines[i + 1] as string).map((c) =>
        c.startsWith(':') && c.endsWith(':') ? 'center' : c.endsWith(':') ? 'right' : c.startsWith(':') ? 'left' : '',
      );
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && (lines[i] as string).trim() !== '' && (lines[i] as string).includes('|')) {
        rows.push(splitRow(lines[i++] as string));
      }
      const cell = (tag: string, t: string, idx: number): string =>
        `<${tag}${aligns[idx] ? ` style="text-align:${aligns[idx]}"` : ''}>${inline(ctx, t)}</${tag}>`;
      html.push(
        `<div class="table-scroll"><table><thead><tr>${head.map((c, k) => cell('th', c, k)).join('')}</tr></thead><tbody>${rows
          .map((r) => `<tr>${head.map((_c, k) => cell('td', r[k] ?? '', k)).join('')}</tr>`)
          .join('')}</tbody></table></div>`,
      );
      continue;
    }
    if (LIST_RE.test(line)) {
      i = renderList(i);
      continue;
    }
    // 문단: 다른 블록이 시작하기 전까지. 줄 끝 두 칸 공백은 줄바꿈이다.
    const para: string[] = [];
    while (i < lines.length) {
      const l = lines[i] as string;
      if (
        l.trim() === '' ||
        /^\s{0,3}(```|~~~|#{1,6}\s|>)/.test(l) ||
        LIST_RE.test(l) ||
        (i + 1 < lines.length && l.includes('|') && isTableSep(lines[i + 1] as string))
      )
        break;
      para.push(l);
      i++;
    }
    html.push(`<p>${para.map((x) => inline(ctx, x.replace(/\s+$/, ''))).join('<br>')}</p>`);
  }
  return {
    html: html.join('\n'),
    toc,
    brokenLinks: [...ctx.broken].sort(),
    mermaidBlocks: mermaid,
    blockedImages: ctx.blockedImages,
  };
}
