import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { getTestRoot } from '../test/harness/test-root.js';
import { judgeBuildInfo, readBuildInfo } from './build-info.js';

const HEAD = 'a'.repeat(40);
const OTHER = 'b'.repeat(40);
let dir: string | null = null;
afterEach(() => {
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
  dir = null;
});

function write(content: string): string {
  dir = fs.mkdtempSync(path.join(getTestRoot().root, 'build-info-'));
  const f = path.join(dir, 'build-info.json');
  fs.writeFileSync(f, content);
  return f;
}

describe('readBuildInfo', () => {
  it('파일이 있으면 내용을 읽는다', () => {
    const f = write(
      JSON.stringify({ commit: HEAD, builtAt: '2026-12-17T00:00:00Z', dirty: false }),
    );
    expect(readBuildInfo(f)).toEqual({
      commit: HEAD,
      builtAt: '2026-12-17T00:00:00Z',
      dirty: false,
    });
  });
  it('파일이 없거나 깨졌으면 unknown', () => {
    const missing = path.join(getTestRoot().root, 'no-such-build-info.json');
    expect(readBuildInfo(missing)).toEqual({ commit: 'unknown', builtAt: 'unknown', dirty: null });
    expect(readBuildInfo(write('{깨짐')).commit).toBe('unknown');
  });
});

describe('judgeBuildInfo', () => {
  const info = { commit: HEAD, builtAt: 't', dirty: false };
  it('HEAD와 같으면 통과', () => {
    expect(judgeBuildInfo(info, HEAD).ok).toBe(true);
  });
  it('HEAD와 다르면 다시 빌드하지 않음 경고', () => {
    const j = judgeBuildInfo(info, OTHER);
    expect(j.ok).toBe(false);
    expect(j.detail).toContain('소스가 갱신됐지만 다시 빌드하지 않음');
  });
  it('빌드 정보가 없으면 경고', () => {
    expect(judgeBuildInfo({ commit: 'unknown', builtAt: 'unknown', dirty: null }, HEAD).ok).toBe(
      false,
    );
  });
  it('HEAD를 못 읽으면 통과(정보만)', () => {
    expect(judgeBuildInfo(info, null).ok).toBe(true);
  });
});
