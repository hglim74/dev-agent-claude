import { describe, expect, it } from 'vitest';
import { countChanges, diffLines, unifiedPatch } from './diff.js';
import { categoryOf, firstHeading, hasDeprecatedMarker, normalizeSpecPath } from './paths.js';
import { classifyUrl, renderMarkdown, resolveRelative } from './render.js';
import { summaryOf } from './service.js';
import {
  computeBranchSeq,
  computeConfirmedVersions,
  versionLabel,
  type CommitChanges,
} from './versions.js';

const ch = (sha: string, files: CommitChanges['files']): CommitChanges => ({ sha, at: 1, files });

describe('TS-SPEC 버전 계산 (06 6.1절)', () => {
  it('확정 버전은 파일을 바꾼 commit 수이고 이름 변경은 번호를 잇는다', () => {
    const s = computeConfirmedVersions([
      ch('a', [{ status: 'A', path: 'spec/a.md', oldPath: null }]),
      ch('b', [{ status: 'M', path: 'spec/a.md', oldPath: null }]),
      ch('c', [{ status: 'R', path: 'spec/b.md', oldPath: 'spec/a.md' }]),
      ch('d', [{ status: 'A', path: 'spec/x.md', oldPath: null }]),
      ch('e', [{ status: 'D', path: 'spec/x.md', oldPath: null }]),
    ]);
    expect(s.counts.get('spec/b.md')).toBe(3);
    expect(s.counts.has('spec/a.md')).toBe(false);
    expect(s.counts.get('spec/x.md')).toBe(2);
    expect(s.deleted.has('spec/x.md')).toBe(true);
  });
  it('개정안 vN+M, 새 문서는 v0+1', () => {
    const b = computeBranchSeq([
      ch('1', [{ status: 'A', path: 'spec/n.md', oldPath: null }]),
      ch('2', [{ status: 'M', path: 'spec/n.md', oldPath: null }]),
      ch('3', [{ status: 'R', path: 'spec/m.md', oldPath: 'spec/old.md' }]),
    ]);
    expect(b.seq.get('spec/n.md')).toBe(2);
    expect(b.seq.get('spec/m.md')).toBe(1);
    expect(b.origin.get('spec/m.md')).toBe('spec/old.md');
    expect(versionLabel(3, 2)).toBe('v3+2');
    expect(versionLabel(0, 1)).toBe('v0+1');
    expect(versionLabel(4, 0)).toBe('v4');
  });
});

describe('경로 규칙 (SEC-23)', () => {
  it('허용 경로만 통과', () => {
    expect(normalizeSpecPath('spec/a/b.md')).toBe('spec/a/b.md');
    expect(normalizeSpecPath('docs/install.md')).toBe('docs/install.md');
    expect(normalizeSpecPath('decisions.md')).toBe('decisions.md');
    for (const bad of ['docs/other.md', 'spec/../x.md', '/etc/passwd', 'spec/', 'a\\b', 'src/x.ts', 'spec//a.md'])
      expect(normalizeSpecPath(bad), bad).toBeNull();
  });
  it('분류·제목·폐기 표시', () => {
    expect(categoryOf('spec/README.md')).toBe('index');
    expect(categoryOf('spec/img.png')).toBe('asset');
    expect(categoryOf('docs/usage.md')).toBe('guide');
    expect(firstHeading('```\n# no\n```\n# 제목 #\n')).toBe('제목');
    expect(hasDeprecatedMarker('# a\n> 문서 상태: 폐기\n')).toBe(true);
    expect(hasDeprecatedMarker('1\n2\n3\n4\n5\n> 문서 상태: 폐기\n')).toBe(false);
    expect(summaryOf('docs(spec): 로그인 잠금 변경 [SHOP-12]')).toBe('로그인 잠금 변경');
  });
});

describe('diff (06 6.2절)', () => {
  it('줄 단위 diff와 통합 patch', () => {
    const ops = diffLines('a\nb\nc\n', 'a\nB\nc\nd\n');
    expect(countChanges(ops)).toEqual({ added: 2, deleted: 1 });
    const p = unifiedPatch('spec/a.md', 'spec/a.md', 'a\nb\nc\n', 'a\nB\nc\nd\n');
    expect(p).toContain('@@ -1,3 +1,4 @@');
    expect(p).toContain('-b\n+B');
    expect(unifiedPatch(null, 'x', 'same', 'same')).toBe('');
    expect(unifiedPatch(null, 'spec/n.md', '', 'x\n')).toContain('--- /dev/null');
  });
  it('매우 큰 입력은 가운데를 통째 교체로 본다', () => {
    const a = Array.from({ length: 3000 }, (_, i) => `a${i}`).join('\n');
    const b = Array.from({ length: 3000 }, (_, i) => `b${i}`).join('\n');
    expect(countChanges(diffLines(a, b))).toEqual({ added: 3000, deleted: 3000 });
  });
});

const R = (src: string, exists: string[] = []) =>
  renderMarkdown(src, { docPath: 'spec/design/a.md', exists: (p) => exists.includes(p) });

describe('ST-2 Markdown 안전 렌더링', () => {
  it('원시 HTML·script는 문자로 표시된다', () => {
    const r = R('<script>alert(1)</script>\n\n<img src=x onerror=alert(1)>\n\n**굵게** <b>x</b>');
    expect(r.html).not.toMatch(/<script|<img src=x|<b>/);
    expect(r.html).toContain('&lt;script&gt;');
    expect(r.html).toContain('<strong>굵게</strong>');
  });
  it('javascript:·data: 링크는 막고 http(s)는 허용', () => {
    for (const u of ['javascript:alert(1)', 'JaVa\tScript:alert(1)', 'data:text/html,x', 'vbscript:x']) {
      const r = R(`[x](${u})`);
      expect(r.html, u).not.toContain('href');
    }
    const ok = R('[g](https://example.com/a?b=1&c=2)');
    expect(ok.html).toContain('href="https://example.com/a?b=1&amp;c=2"');
    expect(ok.html).toContain('noopener');
  });
  it('외부 이미지는 차단하고 내부 이미지는 경로만 남긴다', () => {
    const r = R('![a](https://evil.test/p.png) ![b](//evil.test/p.png) ![c](../img.png "t")', ['spec/img.png']);
    expect(r.html).not.toMatch(/<img[^>]*src=/);
    expect(r.html).toContain('data-spec-path="spec/img.png"');
    expect(r.blockedImages).toBe(2);
  });
  it('상대 링크와 spec 경로 표기는 뷰어 링크, 없으면 깨진 링크', () => {
    const r = R('[a](../b.md#sec) `spec/c.md` [x](../none.md) [o](../../../etc/passwd)', [
      'spec/b.md',
      'spec/c.md',
    ]);
    expect(r.html).toContain('data-spec-path="spec/b.md" data-hash="sec"');
    expect(r.html).toContain('data-spec-path="spec/c.md"');
    expect(r.brokenLinks).toEqual(['../../../etc/passwd', 'spec/none.md']);
  });
  it('표·체크리스트·중첩 목록·코드·Mermaid·목차', () => {
    const r = R(
      '# 제목\n\n| a | b |\n|---|:-:|\n| 1 | 2 |\n\n- [x] 완료\n- [ ] 할 일\n  - 하위\n1. 하나\n\n```mermaid\ngraph TD; A-->B\n```\n\n```ts\nconst a = "<";\n```\n\n## 둘째\n## 둘째',
    );
    expect(r.html).toContain('<div class="table-scroll"><table>');
    expect(r.html).toContain('text-align:center');
    expect(r.html).toContain('type="checkbox" disabled checked');
    expect(r.html).toContain('<ul><li>하위</li></ul>');
    expect(r.html).toContain('data-mermaid="true"');
    expect(r.html).toContain('const a = &quot;&lt;&quot;;');
    expect(r.mermaidBlocks).toBe(1);
    expect(r.toc.map((t) => t.id)).toEqual(['제목', '둘째', '둘째-1']);
  });
  it('주소 판정·상대 경로 해석', () => {
    expect(classifyUrl('mailto:a@b.c', 'spec/a.md').kind).toBe('external');
    expect(classifyUrl('#x', 'spec/a.md')).toEqual({ kind: 'internal', path: 'spec/a.md', hash: 'x' });
    expect(resolveRelative('spec/a/b.md', '../c.md')).toBe('spec/c.md');
    expect(resolveRelative('a.md', '../c.md')).toBeNull();
  });
});
