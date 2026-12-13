import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { getTestRoot } from '../../test/harness/test-root.js';
import { AttachmentStore, checkFileName, looksLikeImage } from './attachment-store.js';

const mkRoot = (): string => fs.mkdtempSync(path.join(getTestRoot().root, 'att-'));

describe('첨부 파일 이름·머리 바이트', () => {
  it('이름 검사', () => {
    expect(checkFileName('a.PNG')).toBe('png');
    for (const bad of ['', 'x'.repeat(256), 'a\u0001.png', 'a/b.png', 'a\\b.png', '.', '..']) {
      expect(() => checkFileName(bad), bad).toThrow();
    }
    expect(() => checkFileName('a.exe')).toThrow();
  });
  it('이미지 머리 바이트', () => {
    const png = Buffer.from('89504e470d0a1a0a00', 'hex');
    expect(looksLikeImage('png', png)).toBe(true);
    expect(looksLikeImage('png', Buffer.from('89504e47', 'hex'))).toBe(false);
    expect(looksLikeImage('jpg', Buffer.from([0xff, 0xd8, 0xff, 0]))).toBe(true);
    expect(looksLikeImage('jpeg', Buffer.from([0xff, 0xd8]))).toBe(false);
    expect(looksLikeImage('jpeg', Buffer.from([0xff, 0xd8, 0x00]))).toBe(false);
    expect(looksLikeImage('jpeg', Buffer.from([0xff, 0x00, 0xff]))).toBe(false);
    expect(looksLikeImage('jpeg', Buffer.from([0x00, 0xd8, 0xff]))).toBe(false);
    expect(looksLikeImage('gif', Buffer.from('GIF89a'))).toBe(true);
    expect(looksLikeImage('gif', Buffer.from('GIF8'))).toBe(false);
    expect(looksLikeImage('gif', Buffer.from('GIF88a'))).toBe(false);
    expect(looksLikeImage('webp', Buffer.from('RIFF0000WEBP'))).toBe(true);
    expect(looksLikeImage('webp', Buffer.from('RIFF0000WEBQ'))).toBe(false);
    expect(looksLikeImage('webp', Buffer.from('RIFX0000WEBP'))).toBe(false);
    expect(looksLikeImage('webp', Buffer.from('RIFF'))).toBe(false);
    expect(looksLikeImage('pdf', Buffer.from('%PDF'))).toBe(false);
  });
});

describe('AttachmentStore', () => {
  it('검증: 개수·크기', () => {
    const s = new AttachmentStore(mkRoot(), () => 'id');
    const f = { fileName: 'a.png', data: Buffer.from('x') };
    expect(() => s.validate(new Array(11).fill(f) as (typeof f)[], 0)).toThrow();
    expect(() => s.validate([f], 0)).not.toThrow();
    expect(() =>
      s.validate([{ fileName: 'a.png', data: Buffer.alloc(20 * 1024 * 1024 + 1) }]),
    ).toThrow();
  });
  it('저장·삭제·경로 해석', () => {
    const root = mkRoot();
    let n = 0;
    const s = new AttachmentStore(root, () => `id${++n}`);
    const [a] = s.save('../evil', [{ fileName: 'a.png', data: Buffer.from('x') }]);
    expect(a!.storedPath).toBe(path.join('attachments', 'project', 'id1.png'));
    expect(s.resolveStored(a!.storedPath)).toBe(path.join(fs.realpathSync(root), a!.storedPath));
    s.remove([a!.storedPath, 'attachments/nope/zz.png', '../outside', 'attachments']);
    expect(fs.existsSync(path.join(root, a!.storedPath))).toBe(false);
    // 같은 id를 두 번 쓰면 두 번째에서 실패하고 앞선 파일을 지운다
    const dup = new AttachmentStore(root, () => 'same');
    expect(() =>
      dup.save('proj', [
        { fileName: 'a.png', data: Buffer.from('1') },
        { fileName: 'b.png', data: Buffer.from('2') },
      ]),
    ).toThrow();
    expect(fs.existsSync(path.join(root, 'attachments', 'proj', 'same.png'))).toBe(false);
  });
  it('심볼릭 링크로 밖을 가리키면 null', () => {
    const root = mkRoot();
    const s = new AttachmentStore(root, () => 'i');
    fs.mkdirSync(path.join(root, 'attachments'), { recursive: true });
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'out-'));
    void outside;
    const target = path.join(getTestRoot().root, 'outside-file');
    fs.writeFileSync(target, 'x');
    fs.symlinkSync(target, path.join(root, 'attachments', 'link.png'));
    expect(s.resolveStored('attachments/link.png')).toBeNull();
    expect(s.resolveStored('attachments/missing.png')).toBe(
      path.join(root, 'attachments', 'missing.png'),
    );
  });
});
