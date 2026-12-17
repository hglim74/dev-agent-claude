import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** `scripts/write-build-info.mjs`가 빌드 때 `dist/build-info.json`에 쓰는 내용 */
export interface BuildInfo {
  commit: string;
  builtAt: string;
  dirty: boolean | null;
}

export const UNKNOWN_BUILD_INFO: BuildInfo = { commit: 'unknown', builtAt: 'unknown', dirty: null };

/** 컴파일된 `dist/`에서는 이 모듈과 같은 폴더에 있다. 소스 실행(tsx·시험)에서는 없다. */
export function defaultBuildInfoFile(): string {
  return path.join(path.dirname(fileURLToPath(import.meta.url)), 'build-info.json');
}

/** 파일이 없거나 형식이 틀리면 `unknown`을 돌려준다(기동을 막지 않는다). */
export function readBuildInfo(file: string = defaultBuildInfoFile()): BuildInfo {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<BuildInfo>;
    return {
      commit: typeof raw.commit === 'string' && raw.commit !== '' ? raw.commit : 'unknown',
      builtAt: typeof raw.builtAt === 'string' && raw.builtAt !== '' ? raw.builtAt : 'unknown',
      dirty: typeof raw.dirty === 'boolean' ? raw.dirty : null,
    };
  } catch {
    return { ...UNKNOWN_BUILD_INFO };
  }
}

export interface BuildInfoJudgement {
  ok: boolean;
  detail: string;
}

/** 빌드 정보와 작업 폴더 git HEAD를 비교해 점검 항목 결과(한국어)를 만든다. */
export function judgeBuildInfo(info: BuildInfo, head: string | null): BuildInfoJudgement {
  const short = (c: string): string => (c === 'unknown' ? c : c.slice(0, 7));
  const base = `빌드 ${short(info.commit)}${info.dirty ? '(수정본)' : ''}, ${info.builtAt}`;
  if (info.commit === 'unknown') {
    return {
      ok: false,
      detail: `빌드 정보가 없습니다(dist/build-info.json 없음). 다시 빌드하세요.`,
    };
  }
  if (head === null) return { ok: true, detail: `${base} (작업 폴더 git HEAD를 읽지 못함)` };
  if (head !== info.commit) {
    return {
      ok: false,
      detail: `소스가 갱신됐지만 다시 빌드하지 않음: 작업 폴더 ${short(head)}, 빌드 ${short(info.commit)}`,
    };
  }
  return { ok: true, detail: base };
}
