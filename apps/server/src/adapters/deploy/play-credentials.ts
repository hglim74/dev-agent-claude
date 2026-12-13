import fs from 'node:fs';
import path from 'node:path';
import { isInside, realPathLoose } from '../../config/server-env.js';
import type { ServiceAccountKey } from './google-play.js';

// 10 9.1·9.4절, 11 SEC-29: Play 서비스 계정 JSON은 `~/.config/devserver/` 아래에서만 읽는다.
// 프로젝트 파일(`keys/<slug>/play-sa.json`)이 있으면 전역(`PLAY_SERVICE_ACCOUNT_FILE`)보다 우선한다.

export class ServiceAccountError extends Error {
  constructor(
    readonly code: 'outside_config_dir' | 'unreadable' | 'invalid' | 'permissions' | 'missing',
    message: string,
  ) {
    super(message);
    this.name = 'ServiceAccountError';
  }
}

export function configDirOf(homeDir: string): string {
  return path.join(homeDir, '.config', 'devserver');
}

export function projectServiceAccountPath(homeDir: string, slug: string): string {
  return path.join(configDirOf(homeDir), 'keys', slug, 'play-sa.json');
}

/** 심볼릭 링크를 해석한 뒤에도 `~/.config/devserver/` 아래의 파일이어야 한다. */
export function assertServiceAccountPath(file: string, homeDir: string): string {
  const allowed = realPathLoose(configDirOf(homeDir));
  const actual = realPathLoose(file);
  if (!isInside(allowed, actual) || actual === allowed) {
    throw new ServiceAccountError(
      'outside_config_dir',
      '서비스 계정 키 파일은 ~/.config/devserver/ 아래에만 둘 수 있습니다(10 9.1절).',
    );
  }
  return actual;
}

/** 우선순위: 프로젝트 파일 → 전역 환경 변수. 없으면 null. */
export function resolveServiceAccountFile(a: {
  homeDir: string;
  slug: string;
  envFile?: string | null | undefined;
}): string | null {
  const project = projectServiceAccountPath(a.homeDir, a.slug);
  if (fs.existsSync(project)) return project;
  return a.envFile ? a.envFile : null;
}

/** 경로 제한·권한(600)·JSON 형식을 확인하고 읽는다. 키 내용은 오류 문구에 넣지 않는다. */
export function loadServiceAccount(file: string, homeDir: string): ServiceAccountKey {
  const actual = assertServiceAccountPath(file, homeDir);
  let st: fs.Stats;
  try {
    st = fs.statSync(actual);
  } catch {
    throw new ServiceAccountError('missing', '서비스 계정 키 파일이 없습니다.');
  }
  if ((st.mode & 0o077) !== 0) {
    throw new ServiceAccountError(
      'permissions',
      '서비스 계정 키 파일 권한이 넓습니다. 600으로 줄여야 합니다(SEC-29).',
    );
  }
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(fs.readFileSync(actual, 'utf8')) as Record<string, unknown>;
  } catch {
    throw new ServiceAccountError(
      'unreadable',
      '서비스 계정 키 파일을 읽거나 해석하지 못했습니다.',
    );
  }
  if (typeof parsed['client_email'] !== 'string' || typeof parsed['private_key'] !== 'string') {
    throw new ServiceAccountError(
      'invalid',
      '서비스 계정 JSON에 client_email·private_key가 없습니다.',
    );
  }
  return {
    client_email: parsed['client_email'],
    private_key: parsed['private_key'],
    ...(typeof parsed['token_uri'] === 'string' ? { token_uri: parsed['token_uri'] } : {}),
  };
}
