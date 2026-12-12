import { execFile } from 'node:child_process';
import type { SandboxRunner, SandboxSpec } from './types.js';

// 11 5.5절 자가 점검: 서비스 안에서 실제 샌드박스를 만들어 "보이면 안 되는 것"이 보이지 않고,
// 프로젝트 `.git`에 쓰기가 실패하며, 작업 폴더에는 쓰기가 성공하는지 확인한다(ERR-AUTH-4).

export interface ExecResult {
  code: number | null;
  stdout: string;
  stderr: string;
  /** 실행 파일이 없거나 실행할 수 없음(`ENOENT`·`EACCES`) */
  spawnErrorCode?: string;
}

export type SelfCheckExec = (
  command: string,
  args: readonly string[],
  timeoutMs: number,
) => Promise<ExecResult>;

export interface HiddenPath {
  /** 사람이 읽는 이름(`server.env`, `~/.ssh` …) */
  label: string;
  path: string;
}

export interface SelfCheckInput {
  runner: SandboxRunner;
  /** 점검용 샌드박스 명세(작업 폴더·`.git`은 점검용 임시 폴더) */
  spec: SandboxSpec;
  /** 보이면 안 되는 경로 목록(5.5절) */
  hidden: readonly HiddenPath[];
  /** 기본: `execFile` */
  exec?: SelfCheckExec;
  timeoutMs?: number;
}

export interface SelfCheckResult {
  ok: boolean;
  /** 실패한 점검의 이름(경로 자체가 아니라 라벨만) */
  failures: string[];
  /** 사람이 읽는 원인 1줄(`ai_blocked.reason`·알림) */
  reason: string | null;
}

export const SELF_CHECK_TIMEOUT_MS = 20_000;

export const execFileExec: SelfCheckExec = (command, args, timeoutMs) =>
  new Promise((resolve) => {
    execFile(
      command,
      [...args],
      { timeout: timeoutMs, encoding: 'utf8', env: {} },
      (err, stdout, stderr) => {
        if (err === null) return resolve({ code: 0, stdout, stderr });
        const e = err as NodeJS.ErrnoException & { code?: number | string };
        if (typeof e.code === 'string') {
          return resolve({ code: null, stdout, stderr, spawnErrorCode: e.code });
        }
        resolve({ code: typeof e.code === 'number' ? e.code : null, stdout, stderr });
      },
    );
  });

// 인자 `$1=작업 폴더`, `$2=.git`, 나머지는 `라벨`과 `경로` 쌍. 경로는 인자로만 전달한다(셸 해석 방지).
const PROBE_SCRIPT = [
  'work="$1"; git="$2"; shift 2',
  'while [ "$#" -ge 2 ]; do',
  '  if [ -e "$2" ] || [ -L "$2" ]; then echo "LEAK|$1"; else echo "OK|$1"; fi',
  '  shift 2',
  'done',
  'if [ -n "$git" ]; then',
  '  if ( : > "$git/.selfcheck-write" ) 2>/dev/null; then echo "LEAK|.git 쓰기"; else echo "OK|.git 쓰기"; fi',
  'fi',
  'if ( : > "$work/.selfcheck-write" ) 2>/dev/null; then echo "OK|작업 폴더 쓰기"; else echo "FAIL|작업 폴더 쓰기"; fi',
].join('\n');

export async function runSandboxSelfCheck(input: SelfCheckInput): Promise<SelfCheckResult> {
  const exec = input.exec ?? execFileExec;
  const { spec } = input;
  const probeArgs = [
    '-c',
    PROBE_SCRIPT,
    'selfcheck',
    spec.workDir,
    spec.projectGitDir ?? '',
    ...input.hidden.flatMap((h) => [h.label, h.path]),
  ];
  let wrapped;
  try {
    wrapped = input.runner.wrap({ command: '/bin/sh', args: probeArgs, cwd: spec.workDir }, spec);
  } catch (e) {
    return fail([`샌드박스 구성: ${(e as Error).message}`]);
  }
  const r = await exec(wrapped.command, wrapped.args, input.timeoutMs ?? SELF_CHECK_TIMEOUT_MS);
  if (r.spawnErrorCode !== undefined) {
    return fail([`${wrapped.command} 실행 불가(${r.spawnErrorCode})`]);
  }
  const lines = r.stdout.split('\n').filter((l) => l.includes('|'));
  const failures: string[] = [];
  const seen = new Set<string>();
  for (const line of lines) {
    const [status, label] = line.split('|') as [string, string];
    seen.add(label);
    if (status !== 'OK') failures.push(label);
  }
  const expected = [...input.hidden.map((h) => h.label), '작업 폴더 쓰기'];
  if (spec.projectGitDir !== undefined) expected.push('.git 쓰기');
  for (const label of expected) if (!seen.has(label)) failures.push(label);
  if (r.code !== 0 && failures.length === 0) {
    failures.push(`샌드박스 안 점검 명령 실패(종료 ${String(r.code)})`);
  }
  return failures.length === 0 ? { ok: true, failures: [], reason: null } : fail(failures);
}

function fail(failures: string[]): SelfCheckResult {
  return {
    ok: false,
    failures,
    reason: `샌드박스 자가 점검 실패: ${failures.join(', ')}`,
  };
}
