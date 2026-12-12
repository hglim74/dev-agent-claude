import type { ServerEnv } from '../server-env.js';
import { SERVER_ENV_SECRET_KEYS } from '../server-env.js';

/** `server.env`에서 서버가 아는 비밀값(SEC-32 ①)을 모은다. 설정되지 않은 선택 값은 건너뛴다. */
export function collectServerEnvSecrets(env: Partial<ServerEnv>): string[] {
  const out: string[] = [];
  for (const k of SERVER_ENV_SECRET_KEYS) {
    const v = (env as Record<string, unknown>)[k];
    if (typeof v === 'string' && v !== '') out.push(v);
  }
  return out;
}
