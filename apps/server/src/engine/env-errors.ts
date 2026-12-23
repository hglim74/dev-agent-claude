// 08 7.4절·ERR-AUTH-1~3: 실행 환경 오류는 티켓의 실패가 아니다. 판정 순서 3번에서 잡아 run을 `interrupted`로,
// 작업을 `queued`로 되돌리고 `ai_blocked`를 기록한다. 같은 작업에서 연속 3회면 그 작업만 `failed`.

export const ENV_ERROR_LIMIT = 3;

export type EnvErrorKind =
  'executable_missing' | 'auth_failed' | 'option_missing' | 'persona_files';

export interface EnvErrorInfo {
  kind: EnvErrorKind;
  /** 원인 1줄(코멘트·`ai_blocked.reason`) */
  reason: string;
}

export interface EnvErrorProbe {
  /** spawn 자체의 실패 코드(`ENOENT`·`EACCES`) */
  spawnErrorCode?: string | null;
  exitCode: number | null;
  /** 첫 응답 이벤트 이후라면 AI가 일을 한 것이므로 환경 오류가 아니다 */
  sawResponseEvent: boolean;
  stderrTail: string;
  /** 결과 이벤트가 오류인 경우의 본문 */
  resultText?: string | null;
  isError?: boolean;
  /** 지시문이 없거나 빈 페르소나(18 4.3절) */
  missingPersonas?: readonly string[];
}

const AUTH_RE =
  /(invalid[\s_-]*(api[\s_-]*)?key|invalid[\s_-]*bearer[\s_-]*token|failed\s+to\s+authenticate|api\s+error:?\s*401\b|authentication[\s_-]*(failed|error)|not\s+(logged|signed)\s*in|please\s+(run\s+)?.{0,20}(login|\/login)|oauth\s+token\s+(has\s+)?(expired|revoked)|token\s+(has\s+)?(expired|revoked)|401\b.{0,40}unauthorized|unauthorized.{0,40}\b401|credentials?\s+(are\s+)?(invalid|expired))/i;
const OPTION_RE =
  /(?:unknown\s+option|unrecognized\s+(?:option|argument)|unknown\s+argument)\s*:?\s*['"`]?(--[\w-]+)/i;

/**
 * 실행 환경 오류인가. 아니면 null.
 * `--max-turns` 거부는 4.1절의 별도 처리(어댑터가 즉시 재실행)이므로 여기서 다루지 않는다.
 */
export function classifyEnvError(p: EnvErrorProbe): EnvErrorInfo | null {
  if (p.missingPersonas && p.missingPersonas.length > 0) {
    return {
      kind: 'persona_files',
      reason: `페르소나 지시문 파일 없음 또는 빈 파일: ${p.missingPersonas.join(', ')}`,
    };
  }
  if (p.spawnErrorCode === 'ENOENT' || p.spawnErrorCode === 'EACCES') {
    return { kind: 'executable_missing', reason: 'claude 실행 파일을 실행할 수 없음' };
  }
  if (p.sawResponseEvent && !p.isError) return null;
  const text = `${p.stderrTail}\n${p.resultText ?? ''}`;
  if (p.exitCode === 127 && /not found|no such file/i.test(text)) {
    return { kind: 'executable_missing', reason: 'claude 실행 파일을 찾을 수 없음' };
  }
  if (p.exitCode === 0 && !p.isError) return null;
  const opt = OPTION_RE.exec(text);
  if (opt && opt[1] !== '--max-turns') {
    return { kind: 'option_missing', reason: `claude가 필수 옵션을 지원하지 않음: ${opt[1]}` };
  }
  if (AUTH_RE.test(text)) {
    return { kind: 'auth_failed', reason: 'claude 인증에 실패함(로그인 만료·토큰 폐기)' };
  }
  return null;
}

/**
 * 같은 작업의 환경 오류 연속 횟수. 환경 오류 외의 종료(성공·일반 실패 등)가 있으면 0으로 돌아간다.
 * 차단이 풀린 뒤의 재실행도 같은 작업이면 이어서 센다.
 */
export function nextEnvErrorStreak(prev: number, thisRunWasEnvError: boolean): number {
  return thisRunWasEnvError ? prev + 1 : 0;
}

export function envErrorStreakExceeded(streak: number): boolean {
  return streak >= ENV_ERROR_LIMIT;
}
