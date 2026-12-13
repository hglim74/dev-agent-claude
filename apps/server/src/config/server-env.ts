import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';

// 15 4절: `server.env`(형식 `KEY=값`, 따옴표 없음). 서버가 직접 읽으며 process.env에 넣지 않는다.
// 권한이 600이 아니면 기동을 거부한다. 오류 문구에는 비밀값을 넣지 않는다(SEC-28~33).

export class ServerEnvError extends Error {
  constructor(
    message: string,
    readonly issues: string[] = [],
  ) {
    super(issues.length > 0 ? `${message}: ${issues.join('; ')}` : message);
    this.name = 'ServerEnvError';
  }
}

const LOG_LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace'] as const;

const abs = z
  .string()
  .min(1)
  .refine((s) => path.isAbsolute(s), '절대 경로여야 합니다');

const schema = z.object({
  PORT: z.coerce.number().int().min(1).max(65535),
  DATA_ROOT: abs,
  PUBLIC_ORIGIN: z.string().refine((s) => {
    try {
      const u = new URL(s);
      return (u.protocol === 'https:' || u.protocol === 'http:') && u.pathname === '/';
    } catch {
      return false;
    }
  }, '경로 없는 http(s) 주소여야 합니다'),
  CLIENT_IP_HEADER: z.string().regex(/^[a-z0-9-]+$/, '소문자 헤더 이름이어야 합니다'),
  LOG_LEVEL: z.enum(LOG_LEVELS),
  SESSION_SECRET: z
    .string()
    .refine((s) => Buffer.from(s, 'base64').length >= 32, '32바이트 이상(base64)이어야 합니다'),
  VAPID_PUBLIC_KEY: z.string().min(1),
  VAPID_PRIVATE_KEY: z.string().min(1),
  VAPID_SUBJECT: z
    .string()
    .regex(/^(mailto:.+@.+|https:\/\/.+)$/, 'mailto: 또는 https: 주소여야 합니다'),
  SYSTEM_REPO_PATH: abs,
  SLACK_BOT_TOKEN: z.string().min(1).optional(),
  SLACK_CHANNEL: z.string().min(1).optional(),
  SLACK_WEBHOOK_URL: z.string().url().optional(),
  PLAY_SERVICE_ACCOUNT_FILE: abs.optional(),
  BUNDLETOOL_JAR: abs.optional(),
});

export type ServerEnv = z.infer<typeof schema>;

export const SERVER_ENV_SECRET_KEYS = [
  'SESSION_SECRET',
  'VAPID_PRIVATE_KEY',
  'SLACK_BOT_TOKEN',
  'SLACK_WEBHOOK_URL',
] as const;

/** `KEY=값` 줄 파싱. 빈 줄과 `#` 주석은 건너뛴다. 값은 따옴표 처리 없이 그대로 쓴다. */
export function parseServerEnvText(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  const lines = text.split(/\r?\n/);
  const bad: string[] = [];
  lines.forEach((raw, i) => {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) return;
    const eq = line.indexOf('=');
    const key = eq > 0 ? line.slice(0, eq).trim() : '';
    if (!/^[A-Z][A-Z0-9_]*$/.test(key)) {
      bad.push(`${i + 1}번째 줄 형식이 KEY=값이 아닙니다`);
      return;
    }
    out[key] = line.slice(eq + 1).trim();
  });
  if (bad.length > 0) throw new ServerEnvError('server.env 형식 오류', bad);
  return out;
}

export interface LoadServerEnvOptions {
  /** 기본 `~/.config/devserver/server.env` */
  file?: string;
  homeDir?: string;
}

/** 설정 폴더. 홈을 따로 주지 않으면 systemd가 넣는 `DEVSERVER_CONFIG_DIR`(15 5.7절)를 먼저 본다. */
export function defaultConfigDir(homeDir?: string): string {
  const fromEnv = process.env.DEVSERVER_CONFIG_DIR;
  if (homeDir === undefined && fromEnv && path.isAbsolute(fromEnv)) return fromEnv;
  return path.join(homeDir ?? os.homedir(), '.config', 'devserver');
}

export function defaultServerEnvPath(homeDir?: string): string {
  return path.join(defaultConfigDir(homeDir), 'server.env');
}

/** 파일 권한이 소유자 읽기·쓰기(600)뿐인지. 그룹·기타 권한이 하나라도 있으면 거부. */
export function assertServerEnvPermissions(file: string): void {
  let st: fs.Stats;
  try {
    st = fs.statSync(file);
  } catch {
    throw new ServerEnvError(`server.env를 읽을 수 없습니다: ${file}`);
  }
  if (!st.isFile()) throw new ServerEnvError(`server.env가 일반 파일이 아닙니다: ${file}`);
  const mode = st.mode & 0o777;
  if (mode !== 0o600) {
    throw new ServerEnvError(
      `server.env 권한이 ${mode.toString(8)}입니다. 600이어야 합니다(chmod 600 ${file})`,
    );
  }
}

function realPathLoose(p: string): string {
  // 존재하지 않는 끝 부분은 가장 가까운 기존 상위 폴더의 실제 경로에 이어 붙인다.
  const rest: string[] = [];
  let cur = path.resolve(p);
  for (;;) {
    try {
      return path.join(fs.realpathSync(cur), ...rest.reverse());
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return path.join(cur, ...rest.reverse());
      rest.push(path.basename(cur));
      cur = parent;
    }
  }
}

export function loadServerEnv(opts: LoadServerEnvOptions = {}): ServerEnv {
  const home = opts.homeDir ?? os.homedir();
  const file = opts.file ?? defaultServerEnvPath(opts.homeDir);
  assertServerEnvPermissions(file);
  const parsed = parseServerEnvText(fs.readFileSync(file, 'utf8'));
  const r = schema.safeParse(parsed);
  const issues: string[] = [];
  if (!r.success) {
    for (const i of r.error.issues) issues.push(`${i.path.join('.')}: ${i.message}`);
    throw new ServerEnvError('server.env 값 오류', issues);
  }
  const env = r.data;

  // Slack: 봇 토큰+채널 쌍 또는 Webhook URL. 한쪽만 있으면 거부.
  if (Boolean(env.SLACK_BOT_TOKEN) !== Boolean(env.SLACK_CHANNEL)) {
    issues.push('SLACK_BOT_TOKEN과 SLACK_CHANNEL은 함께 설정해야 합니다');
  }
  // PLAY_SERVICE_ACCOUNT_FILE은 ~/.config/devserver/ 아래만 허용(심볼릭 링크 해석 후 검사).
  if (env.PLAY_SERVICE_ACCOUNT_FILE) {
    const allowed = realPathLoose(path.join(home, '.config', 'devserver'));
    const actual = realPathLoose(env.PLAY_SERVICE_ACCOUNT_FILE);
    if (!isInside(allowed, actual) || actual === allowed) {
      issues.push('PLAY_SERVICE_ACCOUNT_FILE: ~/.config/devserver/ 아래 파일만 허용됩니다');
    }
  }
  // dataRoot는 기본 허용 루트(프로젝트 루트) 밖에 둔다(02 7절). 전역 설정으로 바뀐 allowedRoots는
  // effective.ts가 다시 검사한다.
  const defaultRoot = realPathLoose(path.join(home, 'project'));
  const dataRoot = realPathLoose(env.DATA_ROOT);
  if (isInside(defaultRoot, dataRoot) || isInside(dataRoot, defaultRoot)) {
    issues.push('DATA_ROOT: 허용 루트(~/project) 안이거나 그것을 포함할 수 없습니다');
  }
  if (issues.length > 0) throw new ServerEnvError('server.env 값 오류', issues);
  return env;
}

/** 로그·진단 출력용: 비밀값은 "설정됨"으로만 표시한다. */
export function redactServerEnv(env: ServerEnv): Record<string, string | number> {
  const out: Record<string, string | number> = {};
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) continue;
    out[k] = (SERVER_ENV_SECRET_KEYS as readonly string[]).includes(k)
      ? '설정됨'
      : (v as string | number);
  }
  return out;
}

export function isInside(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

export { realPathLoose };
