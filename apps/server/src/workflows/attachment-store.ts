import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { svcError } from './errors.js';

// 04 4.3절·12 5.2절: 첨부 형식·크기·개수 검사와 파일 저장. 저장 위치는 `<dataRoot>/attachments/<project-slug>/`.
// 사용자가 준 파일 이름은 표시용으로만 쓰고 디스크 이름에는 쓰지 않는다(경로 이탈 차단).

export const ATTACHMENT_MIME: Readonly<Record<string, string>> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  pdf: 'application/pdf',
  txt: 'text/plain; charset=utf-8',
  md: 'text/markdown; charset=utf-8',
  log: 'text/plain; charset=utf-8',
  json: 'application/json',
  yaml: 'application/yaml',
  csv: 'text/csv; charset=utf-8',
  zip: 'application/zip',
};
export const IMAGE_EXTENSIONS = ['png', 'jpg', 'jpeg', 'gif', 'webp'] as const;
export const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
export const MAX_ATTACHMENTS_PER_TARGET = 10;

export interface IncomingFile {
  fileName: string;
  data: Buffer;
}

export interface StoredFile {
  fileName: string;
  /** `<dataRoot>` 기준 상대 경로 */
  storedPath: string;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
}

/** 파일 이름 검사: 경로 구분자·`..`·NUL·제어 문자를 거부하고 확장자를 돌려 준다. */
export function checkFileName(name: string): string {
  // eslint-disable-next-line no-control-regex
  if (name === '' || name.length > 255 || /[\u0000-\u001f\u007f]/.test(name)) {
    throw svcError('path_denied', '파일 이름이 올바르지 않습니다.');
  }
  if (name.includes('/') || name.includes('\\') || name === '.' || name === '..') {
    throw svcError('path_denied', '파일 이름에 경로를 쓸 수 없습니다.');
  }
  const ext = path.extname(name).slice(1).toLowerCase();
  if (!(ext in ATTACHMENT_MIME)) {
    throw svcError(
      'attachment_type',
      `허용하지 않는 파일 형식입니다(${Object.keys(ATTACHMENT_MIME).join(', ')}).`,
      { details: [{ path: 'files', message: name }] },
    );
  }
  return ext;
}

/** 이미지 파일 머리 바이트가 확장자와 맞는가(SEC-14: 확인된 이미지만 화면에 직접 표시) */
export function looksLikeImage(ext: string, head: Buffer): boolean {
  switch (ext) {
    case 'png':
      return head.length >= 8 && head.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'));
    case 'jpg':
    case 'jpeg':
      return head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff;
    case 'gif':
      return head.length >= 6 && /^GIF8[79]a$/.test(head.subarray(0, 6).toString('latin1'));
    case 'webp':
      return (
        head.length >= 12 &&
        head.subarray(0, 4).toString('latin1') === 'RIFF' &&
        head.subarray(8, 12).toString('latin1') === 'WEBP'
      );
    default:
      return false;
  }
}

function safeSegment(s: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(s) && !s.includes('..');
}

export class AttachmentStore {
  readonly root: string;

  constructor(
    dataRoot: string,
    private readonly nextId: () => string,
  ) {
    this.dataRoot = dataRoot;
    this.root = path.join(dataRoot, 'attachments');
  }
  private readonly dataRoot: string;

  /** 개수·형식·크기 검사(디스크는 건드리지 않는다). `existing`은 같은 대상에 이미 있는 첨부 수 */
  validate(files: IncomingFile[], existing = 0): void {
    if (existing + files.length > MAX_ATTACHMENTS_PER_TARGET) {
      throw svcError(
        'attachment_limit',
        `첨부는 대상당 ${MAX_ATTACHMENTS_PER_TARGET}개까지입니다.`,
      );
    }
    for (const f of files) {
      checkFileName(f.fileName);
      if (f.data.length > MAX_ATTACHMENT_BYTES) {
        throw svcError('payload_too_large', '첨부 파일은 20MB까지입니다.');
      }
    }
  }

  /** 검사를 통과한 파일을 디스크에 쓴다. 하나라도 실패하면 이미 쓴 파일을 지운다. */
  save(projectSlug: string, files: IncomingFile[]): StoredFile[] {
    const slug = safeSegment(projectSlug) ? projectSlug : 'project';
    const dir = path.join(this.root, slug);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const done: StoredFile[] = [];
    try {
      for (const f of files) {
        const ext = checkFileName(f.fileName);
        const rel = path.join('attachments', slug, `${this.nextId()}.${ext}`);
        const abs = path.join(this.dataRoot, rel);
        fs.writeFileSync(abs, f.data, { mode: 0o600, flag: 'wx' });
        done.push({
          fileName: f.fileName,
          storedPath: rel,
          mimeType: ATTACHMENT_MIME[ext]!,
          sizeBytes: f.data.length,
          sha256: createHash('sha256').update(f.data).digest('hex'),
        });
      }
    } catch (e) {
      this.remove(done.map((d) => d.storedPath));
      throw e;
    }
    return done;
  }

  remove(storedPaths: string[]): void {
    for (const p of storedPaths) {
      try {
        const abs = this.resolveStored(p);
        if (abs) fs.rmSync(abs, { force: true });
      } catch {
        // 지우지 못한 파일은 보존 기간 정리에서 다시 시도한다.
      }
    }
  }

  /** 저장 경로를 절대 경로로. `<dataRoot>/attachments` 밖(심볼릭 링크 포함)이면 null */
  resolveStored(storedPath: string): string | null {
    const abs = path.resolve(this.dataRoot, storedPath);
    const rel = path.relative(this.root, abs);
    if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) return null;
    try {
      const real = fs.realpathSync(abs);
      const realRoot = fs.realpathSync(this.root);
      const r2 = path.relative(realRoot, real);
      if (r2.startsWith('..') || path.isAbsolute(r2)) return null;
      return real;
    } catch {
      // 파일이 없으면 이탈 여부만 확인한 경로를 돌려 호출자가 404로 처리하게 한다.
      return abs;
    }
  }
}
