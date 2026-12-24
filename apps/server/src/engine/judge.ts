import type { AiJobKind } from '@devserver/shared';
import type { AiOutcome } from '../adapters/ai/claude-adapter.js';
import type { EnvErrorInfo } from './env-errors.js';
import type { ContractError, ValidatedOutput } from './output-contract.js';

// 08 7.1·7.2절: 판정은 위에서부터 첫 일치로 정한다. 이 파일은 순수 함수만 둔다 —
// 사실(종료 코드, 파일 변경, 검증 명령 결과 등)은 호출자가 모아 넘기고, 여기서는 순서와 분기만 결정한다.

export type Verdict = 'interrupted' | 'limit_reached' | 'needs_decision' | 'failed' | 'succeeded';

export type FailureCode =
  | 'timeout_run'
  | 'timeout_no_output'
  | 'exit_nonzero'
  | 'no_result'
  | 'error_result'
  | 'contract'
  | 'decision_in_auto'
  | 'out_of_scope'
  | 'kind_check'
  | 'budget'
  | 'verify'
  | 'verify_unavailable'
  | 'commit';

export interface JudgeResult {
  verdict: Verdict;
  /** 종료 코멘트·`failure_summary`에 쓰는 1줄 원인 */
  reason: string;
  code?: FailureCode;
  /** `interrupted` 사유 */
  interruptReason?: 'stop' | 'cancel' | 'server' | 'resource' | 'environment';
  /** 형식 오류면 같은 세션에 형식 재요청(5.3절)을 보낼 오류 목록 */
  contractErrors?: ContractError[];
  /** 환경 오류 정보(7.4절) */
  envError?: EnvErrorInfo;
  /** 재시도 횟수를 쓰는가(7.3절: `failed`만) */
  consumesRetry: boolean;
}

export type KindCheck = { ok: true } | { ok: false; reason: string };

export interface JudgeInput {
  /** 1. 중지·취소·서버 종료·자원 일시정지 */
  abortKind: 'stop' | 'cancel' | 'server' | 'resource' | null;
  /** 2. 사용량 한도 감지 결과(8.1절) */
  limitReached: boolean;
  /** ERR-LIM-5: 호출당 예산 초과(한도가 아니라 실패) */
  budgetExceeded?: boolean;
  /** 3. 실행 환경 오류(7.4절) */
  envError: EnvErrorInfo | null;
  /** 4. */
  adapterOutcome: AiOutcome;
  exitCode: number | null;
  sawResult: boolean;
  isError: boolean;
  /** 5·6. 결과 검증(결과 이벤트가 없으면 null) */
  output: ValidatedOutput | null;
  /** 6. 이번 작업에 적용된 `onConflict`(5.1절 규칙 반영 후) */
  onConflict: 'ask' | 'pause' | 'auto';
  /** 7. run이 바꿔서 되돌린 범위 밖 파일 */
  outOfScopeFiles: readonly string[];
  /** 8. 유형별 검사 */
  kindCheck: KindCheck;
  /** 9. 검증 명령(실행 안 했으면 ran=false). `tail`은 명령 없음(127·126) 판별에 쓴다 */
  verify: { ran: boolean; exitCode: number | null; tail?: string };
  /** 10. */
  commit: { ok: boolean; message?: string };
}

const fail = (
  code: FailureCode,
  reason: string,
  extra: Partial<JudgeResult> = {},
): JudgeResult => ({
  verdict: 'failed',
  reason,
  code,
  consumesRetry: true,
  ...extra,
});

export function judgeRun(i: JudgeInput): JudgeResult {
  if (i.abortKind) {
    return {
      verdict: 'interrupted',
      reason: '중단됨',
      interruptReason: i.abortKind,
      consumesRetry: false,
    };
  }
  if (i.limitReached)
    return { verdict: 'limit_reached', reason: '사용량 한도', consumesRetry: false };
  if (i.envError) {
    return {
      verdict: 'interrupted',
      reason: i.envError.reason,
      interruptReason: 'environment',
      envError: i.envError,
      consumesRetry: false,
    };
  }
  if (i.budgetExceeded) return fail('budget', '호출당 예산을 초과했습니다.');
  if (i.adapterOutcome === 'timed_out_run') return fail('timeout_run', '실행 시간 초과');
  if (i.adapterOutcome === 'timed_out_no_output') return fail('timeout_no_output', '응답 없음');
  if (i.adapterOutcome === 'aborted') {
    // 호출자가 abortKind를 넘기지 않은 중단은 서버 종료로 본다
    return {
      verdict: 'interrupted',
      reason: '중단됨',
      interruptReason: 'server',
      consumesRetry: false,
    };
  }
  if (i.exitCode !== 0) return fail('exit_nonzero', `종료 코드 ${String(i.exitCode)}`);
  if (!i.sawResult) return fail('no_result', '결과 이벤트 없음');
  if (i.isError) return fail('error_result', 'AI가 오류 결과를 반환함');
  if (!i.output) return fail('no_result', '결과 없음');
  if (!i.output.ok) {
    return fail('contract', 'AI 결과 형식 오류', { contractErrors: i.output.errors });
  }
  if (i.output.value.outcome === 'needs_decision') {
    if (i.onConflict === 'auto') {
      return fail('decision_in_auto', 'auto 모드에서 결정 요청이 반환됨');
    }
    return { verdict: 'needs_decision', reason: '의사결정 필요', consumesRetry: false };
  }
  if (i.outOfScopeFiles.length > 0) {
    return fail(
      'out_of_scope',
      `허용 범위 밖 파일 변경: ${i.outOfScopeFiles.slice(0, 5).join(', ')}`,
    );
  }
  if (!i.kindCheck.ok) return fail('kind_check', i.kindCheck.reason);
  if (i.verify.ran && i.verify.exitCode !== 0) {
    // 검증 도구가 서버에 없으면 코드 문제가 아니다. AI 재시도로 고칠 수 없으니 재시도 없이 멈춘다.
    const unavailable = verifyUnavailableReason(i.verify.exitCode, i.verify.tail ?? '');
    if (unavailable) return fail('verify_unavailable', unavailable, { consumesRetry: false });
    return fail('verify', `검증 명령 실패(종료 코드 ${String(i.verify.exitCode)})`);
  }
  if (!i.commit.ok) return fail('commit', i.commit.message ?? 'commit 실패');
  return { verdict: 'succeeded', reason: '성공', consumesRetry: false };
}

// bash: `x: command not found`, dash(`sh -c`, npm 스크립트): `sh: 1: x: not found`
const MISSING_CMD_RE =
  /(?:^|\n)[^\n]*?([\w./+-]+): (?:command not found|not found|No such file or directory)/;
const NO_EXEC_RE = /(?:^|\n)[^\n]*?([\w./+-]+): Permission denied/;
/** 보통 프로젝트 의존성(`node_modules/.bin`)으로 설치되는 도구 */
const LOCAL_DEP_TOOLS = new Set([
  'eslint',
  'prettier',
  'tsc',
  'vitest',
  'jest',
  'vite',
  'next',
  'playwright',
  'tsx',
  'ts-node',
  'mocha',
  'webpack',
  'rollup',
  'esbuild',
  'turbo',
  'nx',
]);
/** npm 스크립트 실행 머리줄(`> pkg@1.0.0 lint`) */
const NPM_SCRIPT_RE = /(?:^|\n)> [^\n]*@[^\n]* /;

/** 없는 명령이 서버 도구가 아니라 설치되지 않은 프로젝트 의존성으로 보이는가 */
function looksLikeMissingDeps(cmd: string | undefined, tail: string): boolean {
  if (cmd && LOCAL_DEP_TOOLS.has(cmd.slice(cmd.lastIndexOf('/') + 1))) return true;
  return tail.includes('node_modules') || NPM_SCRIPT_RE.test(tail);
}

/**
 * 검증 명령을 실행조차 못 했는가(bash의 127 명령 없음·126 실행 불가). 아니면 null.
 * 이 경우 검증을 통과한 것도, 코드가 틀린 것도 아니므로 성공으로도 일반 실패로도 보지 않는다.
 */
export function verifyUnavailableReason(exitCode: number | null, tail: string): string | null {
  if (exitCode === 127) {
    const cmd = MISSING_CMD_RE.exec(tail)?.[1];
    const head = `검증 명령을 실행할 수 없음: ${cmd ?? '명령'}을(를) 찾을 수 없습니다(종료 코드 127).`;
    return looksLikeMissingDeps(cmd, tail)
      ? `${head} 프로젝트 의존성이 설치되지 않았을 수 있습니다. 프로젝트 설정의 setupCommand(예: npm ci)를 확인하거나 worktree에서 의존성을 설치한 뒤 재시도하세요.`
      : `${head} 서버 PATH에 도구를 설치한 뒤 재시도하세요.`;
  }
  if (exitCode === 126) {
    const cmd = NO_EXEC_RE.exec(tail)?.[1];
    return `검증 명령을 실행할 수 없음: ${cmd ?? '명령'} 실행 권한이 없습니다(종료 코드 126). 권한을 고친 뒤 재시도하세요.`;
  }
  return null;
}

/** 7.1절 7번의 상시 범위 밖 경로(어느 유형에서도). */
export function isAlwaysOutOfScope(relPath: string): boolean {
  const p = relPath.replace(/^\.\//, '');
  return p === '.mcp.json' || p.startsWith('.claude/') || p.startsWith('.github/workflows/');
}

export interface KindFacts {
  kind: AiJobKind;
  ticketType?: string;
  /** `spec_doc`: 대상 문서가 존재하고 비어 있지 않은가 / 삭제 작업이면 없는가 */
  docAction?: 'create' | 'modify' | 'delete';
  docNonEmpty?: boolean;
  docExists?: boolean;
  /** `spec_doc` 결과의 `checks` */
  checks?: readonly { passed: boolean }[];
  /** `spec_optimize`: `spec/README.md`가 비어 있지 않은가 */
  specReadmeNonEmpty?: boolean;
  /** `implement`·`guide`: 작업 트리에 변경이 있는가 */
  hasChanges?: boolean;
  noChangeReason?: string;
  /** `guide` */
  guideUpdate?: 'updated' | 'not_needed';
  installDocNonEmpty?: boolean;
  usageDocNonEmpty?: boolean;
  /** `claude_init`·`import_claude_md` */
  claudeMdNonEmpty?: boolean;
}

/** 7.2절 표의 "성공 조건"(7.1의 1~7 통과에 더해). `data` 검증은 출력 계약이 이미 했다. */
export function checkKindSpecific(f: KindFacts): KindCheck {
  const bad = (reason: string): KindCheck => ({ ok: false, reason });
  switch (f.kind) {
    case 'spec_doc': {
      if (f.docAction === 'delete') {
        return f.docExists ? bad('삭제할 문서가 아직 있음') : { ok: true };
      }
      if (!f.docNonEmpty) return bad('문서 파일이 없거나 비어 있음');
      const failed = (f.checks ?? []).filter((c) => !c.passed).length;
      return failed > 0 ? bad(`검증 기준 ${failed}개 미통과`) : { ok: true };
    }
    case 'spec_optimize':
      return f.specReadmeNonEmpty ? { ok: true } : bad('spec/README.md가 없거나 비어 있음');
    case 'implement':
      return f.hasChanges || f.noChangeReason?.trim()
        ? { ok: true }
        : bad('변경도 noChangeReason도 없음');
    case 'guide':
      if (f.ticketType === 'enhancement') {
        return f.hasChanges || f.guideUpdate === 'not_needed'
          ? { ok: true }
          : bad('가이드 변경도 not_needed도 없음');
      }
      return f.installDocNonEmpty && f.usageDocNonEmpty
        ? { ok: true }
        : bad('docs/install.md·docs/usage.md 본문이 비어 있음');
    case 'claude_init':
    case 'import_claude_md':
      return f.claudeMdNonEmpty ? { ok: true } : bad('CLAUDE.md가 없거나 비어 있음');
    default:
      return { ok: true };
  }
}

/** `verifyCommand`를 돌려야 하는가(7.2절): `implement`는 항상, 그 밖은 문서 영역 밖 파일이 바뀐 경우. */
export function shouldRunVerify(kind: AiJobKind, changedFiles: readonly string[]): boolean {
  if (kind === 'implement') return true;
  return changedFiles.some(
    (f) =>
      !(
        f.startsWith('spec/') ||
        f.startsWith('docs/') ||
        f === 'decisions.md' ||
        f === 'CLAUDE.md'
      ),
  );
}
