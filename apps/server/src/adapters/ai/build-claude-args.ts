// 08 4.2절: 인자 배열은 이 함수에서만 만들고 셸을 거치지 않는다. 페르소나는 입력으로 받지 않는다(역할 지시는 stdin 프롬프트에만).
// `--continue`·`--append-system-prompt`는 쓰지 않는다(INH-13).

export const PERMISSION_STRATEGIES = ['bypass', 'auto', 'acceptEdits', 'allowed'] as const;
export type PermissionStrategy = (typeof PERMISSION_STRATEGIES)[number];

/** 파일을 바꾸지 못하게 막는 작업 유형(08 4.2절) */
export const READ_ONLY_TOOLS = 'Edit,Write,NotebookEdit';

export interface BuildClaudeArgsInput {
  /** 새 세션이면 `--session-id`, 이어하기면 `--resume`으로 같은 UUID를 쓴다 */
  sessionId: string;
  resume: boolean;
  jsonSchema?: string | object | null;
  /** null·undefined면 `--max-turns`를 주지 않는다(CLI가 거부한 경우, 08 4.1절) */
  maxTurns?: number | null;
  permissionStrategy: PermissionStrategy;
  /** `permissionStrategy='allowed'`일 때 `--allowedTools`로 넘길 도구 */
  allowedTools?: readonly string[];
  model?: string | null;
  fallbackModel?: string | null;
  maxBudgetUsd?: number | null;
  /** analyze·spec_plan·failure_analysis */
  readOnly?: boolean;
  /** 첨부 입력 폴더(`logs/runs/<run-id>/inputs`) */
  addDirs?: readonly string[];
  /** 서버가 root로 실행 중인가. root면 `bypass`를 `auto`로 바꾼다(INH-02) */
  isRoot: boolean;
}

export interface BuiltClaudeArgs {
  args: string[];
  /** 실제로 적용한 권한 전략(root 전환 반영) */
  effectivePermissionStrategy: PermissionStrategy;
  /** root라서 `bypass`→`auto`로 바꿨는가(run 시작 코멘트에 표시) */
  downgradedFromBypass: boolean;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function buildClaudeArgs(input: BuildClaudeArgsInput): BuiltClaudeArgs {
  if (!UUID_RE.test(input.sessionId)) {
    throw new Error(`세션 ID가 UUID 형식이 아닙니다: ${input.sessionId}`);
  }
  if (!PERMISSION_STRATEGIES.includes(input.permissionStrategy)) {
    throw new Error(`알 수 없는 권한 전략: ${String(input.permissionStrategy)}`);
  }
  const downgraded = input.permissionStrategy === 'bypass' && input.isRoot;
  const strategy: PermissionStrategy = downgraded ? 'auto' : input.permissionStrategy;

  const args = [
    '-p',
    '--output-format',
    'stream-json',
    '--verbose',
    '--setting-sources',
    'user',
    '--strict-mcp-config',
    input.resume ? '--resume' : '--session-id',
    input.sessionId,
  ];
  if (input.jsonSchema != null) {
    args.push(
      '--json-schema',
      typeof input.jsonSchema === 'string' ? input.jsonSchema : JSON.stringify(input.jsonSchema),
    );
  }
  if (input.maxTurns != null) {
    if (!Number.isInteger(input.maxTurns) || input.maxTurns < 1) {
      throw new Error(`--max-turns는 1 이상의 정수여야 합니다: ${input.maxTurns}`);
    }
    args.push('--max-turns', String(input.maxTurns));
  }
  switch (strategy) {
    case 'bypass':
      args.push('--dangerously-skip-permissions');
      break;
    case 'auto':
    case 'acceptEdits':
      args.push('--permission-mode', strategy, '--permission-prompts', 'none');
      break;
    case 'allowed': {
      const tools = (input.allowedTools ?? []).filter((t) => t.trim() !== '');
      if (tools.length === 0)
        throw new Error("permissionStrategy 'allowed'는 allowedTools가 필요합니다.");
      args.push('--allowedTools', tools.join(','), '--permission-prompts', 'none');
      break;
    }
  }
  if (input.model) args.push('--model', input.model);
  if (input.fallbackModel) args.push('--fallback-model', input.fallbackModel);
  if (input.maxBudgetUsd != null) args.push('--max-budget-usd', String(input.maxBudgetUsd));
  if (input.readOnly) args.push('--disallowedTools', READ_ONLY_TOOLS);
  for (const dir of input.addDirs ?? []) args.push('--add-dir', dir);

  return { args, effectivePermissionStrategy: strategy, downgradedFromBypass: downgraded };
}

// 08 4.3절: 환경 변수는 허용 목록만 전달한다. `server.env`의 비밀값은 전달하지 않는다.
// 도구 위치(`JAVA_HOME`·`ANDROID_HOME`·`ANDROID_SDK_ROOT`)는 비밀이 아니고 Flutter·Gradle이 찾는다.
const ALLOWED_NAMES = new Set([
  'PATH',
  'HOME',
  'USER',
  'SHELL',
  'LANG',
  'LC_ALL',
  'TZ',
  'TERM',
  'JAVA_HOME',
  'ANDROID_HOME',
  'ANDROID_SDK_ROOT',
]);
const ALLOWED_PREFIXES = ['ANTHROPIC_', 'CLAUDE_'];

export const PORT_COUNT = 100;
export const PORT_BASE_START = 20_000;

export interface BuildClaudeEnvInput {
  /** 보통 `process.env` */
  base: Record<string, string | undefined>;
  /** `claude.env`에서 읽은 인증 토큰 등(허용 목록과 무관하게 전달, 11 5.2절) */
  claudeEnv?: Record<string, string>;
  /** 시험 포트 번호 0~15(19 9절). null이면 포트 변수를 만들지 않는다 */
  portSlot?: number | null;
}

export function isAllowedEnvName(name: string): boolean {
  return ALLOWED_NAMES.has(name) || ALLOWED_PREFIXES.some((p) => name.startsWith(p));
}

export function buildClaudeEnv(input: BuildClaudeEnvInput): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(input.base)) {
    if (v !== undefined && isAllowedEnvName(k)) env[k] = v;
  }
  Object.assign(env, input.claudeEnv ?? {});
  env.GRADLE_OPTS = '-Dorg.gradle.daemon=false';
  if (input.portSlot != null) {
    const base = PORT_BASE_START + PORT_COUNT * input.portSlot;
    env.DEVSERVER_PORT_BASE = String(base);
    env.DEVSERVER_PORT_COUNT = String(PORT_COUNT);
    env.PORT = String(base);
  }
  return env;
}
