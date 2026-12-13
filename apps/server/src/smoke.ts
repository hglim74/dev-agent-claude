import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { ServerEnv } from './config/index.js';
import { NoopSupervisor } from './lifecycle.js';
import type { RunningServer } from './main.js';

// 21 8.2절 3단계·15 8.0절: `--smoke`는 새 버전을 시험으로 띄우는 모드다.
// 작업 배정·알림·외부 호출·주기 작업을 모두 끄고(`autoStart`를 넘기지 않음), `PORT=0`, 임시 데이터 폴더만 쓴다.
// 마이그레이션과 `/healthz`가 통과하면 한 줄(`SMOKE_OK`)을 출력한다. 운영 `server.env`·`master.key`는 읽지 않는다.

export const SMOKE_ROOT_ENV = 'DEVSERVER_SMOKE_ROOT';

export function smokeServerEnv(root: string): ServerEnv {
  return {
    PORT: 1,
    DATA_ROOT: root,
    PUBLIC_ORIGIN: 'http://127.0.0.1',
    CLIENT_IP_HEADER: 'x-forwarded-for',
    LOG_LEVEL: 'error',
    SESSION_SECRET: crypto.randomBytes(32).toString('base64'),
    VAPID_PUBLIC_KEY: 'smoke',
    VAPID_PRIVATE_KEY: 'smoke',
    VAPID_SUBJECT: 'mailto:smoke@localhost',
    SYSTEM_REPO_PATH: path.join(root, 'repo'),
  };
}

/** 종료 코드: 0 통과, 1 실패. 출력은 `out`으로 낸다. */
export async function runSmoke(
  env: NodeJS.ProcessEnv,
  out: (line: string) => void,
): Promise<number> {
  const root = env[SMOKE_ROOT_ENV];
  if (!root || !path.isAbsolute(root)) {
    out(`SMOKE_FAIL ${SMOKE_ROOT_ENV}가 절대 경로가 아닙니다.`);
    return 1;
  }
  let server: RunningServer | null = null;
  try {
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    const { startServer } = await import('./main.js');
    server = await startServer({
      env: smokeServerEnv(root),
      port: 0,
      masterKey: crypto.randomBytes(32),
      supervisor: new NoopSupervisor(),
      homeDir: root,
      releaseDir: path.join(root, 'apps'),
    });
    const res = await fetch(`${server.url}/healthz`);
    if (!res.ok) {
      out(`SMOKE_FAIL /healthz ${res.status}`);
      return 1;
    }
    out(`SMOKE_OK port=${server.port}`);
    return 0;
  } catch (e) {
    out(`SMOKE_FAIL ${(e as Error).message}`.slice(0, 500));
    return 1;
  } finally {
    await server?.stop('smoke').catch(() => undefined);
  }
}
