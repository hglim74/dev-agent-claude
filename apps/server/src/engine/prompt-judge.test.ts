import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { getTestRoot } from '../../test/harness/test-root.js';
import { describe, expect, it } from 'vitest';
import { PERSONA_IDS } from '@devserver/shared';
import { emptySummary } from '../adapters/ai/stream-parser.js';
import {
  assembleFirstPrompt,
  assembleResumePrompt,
  effectiveOnConflict,
  missingPersonaFiles,
  renderTemplate,
  type PromptInput,
} from '../prompts/index.js';
import { classifyEnvError, nextEnvErrorStreak, envErrorStreakExceeded } from './env-errors.js';
import {
  checkKindSpecific,
  isAlwaysOutOfScope,
  judgeRun,
  reasonWithContract,
  shouldRunVerify,
  type JudgeInput,
} from './judge.js';
import {
  extractRawResult,
  readAiOutput,
  specImpactFlags,
  validateAiOutput,
} from './output-contract.js';
import {
  decideNext,
  followUpFor,
  isLockWaitTimeout,
  isMaxTurnsReached,
  nextMaxTurns,
} from './retry.js';

const okOut = { outcome: 'completed', summary: '끝', data: {} };
const base: PromptInput = {
  kind: 'implement',
  projectName: '샵',
  ticketKey: 'SHOP-1',
  cwd: '/w',
  writeScope: '프로젝트 폴더',
  portBase: 20000,
  portEnd: 20006,
  persona: 'impl_database',
  onConflict: 'ask',
  inputMaterials: '항목 {{x}}',
  verifyCommand: 'npm test',
};

describe('프롬프트', () => {
  it('치환 값 안의 {{는 다시 해석하지 않는다', () => {
    expect(renderTemplate('a {{v}} b', { v: '{{v}}' })).toBe('a {{v}} b');
    expect(() => renderTemplate('{{nope}}', {})).toThrow();
  });
  it('조립 순서와 역할 블록', () => {
    const p = assembleFirstPrompt({
      ...base,
      decisionsPath: '/w/decisions.md',
      projectPersonaInstruction: '추가',
    });
    const order = [
      "너는 '샵'",
      '[역할] 구현 DB',
      '[프로젝트 역할 지침]',
      '[의사결정 지침]',
      '[작업 본문]',
      '\n[입력 자료]\n',
      '\n[출력 지침]\n',
    ].map((s) => p.indexOf(s));
    expect(order.every((n) => n >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(p).toContain("먼저 '/w/decisions.md'의 기존 결정을 확인하고 지켜라.");
    expect(p).toContain("검증 명령 'npm test'");
    expect(p).toContain('항목 {{x}}');
  });
  it('프로젝트 지침이 비면 블록 생략, auto/ask 문구, decisions 불가 유형은 autoDecisions', () => {
    expect(assembleFirstPrompt({ ...base, projectPersonaInstruction: ' ' })).not.toContain(
      '[프로젝트 역할 지침]',
    );
    expect(assembleFirstPrompt({ ...base, onConflict: 'auto' })).toContain('멈추지 않는다');
    const a = assembleFirstPrompt({ ...base, kind: 'analyze' });
    expect(a).toContain('autoDecisions에 담는다');
    expect(a).not.toContain('decisions.md에 한 줄로 남긴다');
  });
  it('analyze 본문이 data 필드(causeSummary·impactScope·specVerdict·verdictReason)를 알려준다', () => {
    const a = assembleFirstPrompt({ ...base, kind: 'analyze' });
    for (const k of ['causeSummary', 'impactScope', 'specVerdict', 'verdictReason'])
      expect(a).toContain(k);
  });
  it('다른 유형 본문도 data 필드를 알려준다', () => {
    const want: Record<string, string[]> = {
      spec_plan: ['documents', 'criteria'],
      spec_doc: ['checks', 'specImpact'],
      spec_cross_check: ['changedDocs', 'fixedIssues'],
      spec_optimize: ['changedDocs', 'specImpact'],
      failure_analysis: ['causeSummary', 'issueDraft'],
      guide: ['guideUpdate'],
    };
    for (const [kind, keys] of Object.entries(want)) {
      const p = assembleFirstPrompt({ ...base, kind: kind as typeof base.kind });
      for (const k of keys) expect(p, `${kind}:${k}`).toContain(k);
    }
  });
  it('effectiveOnConflict 고정 규칙', () => {
    expect(effectiveOnConflict('claude_init', 'ask')).toBe('auto');
    expect(effectiveOnConflict('implement', 'auto', true)).toBe('ask');
    expect(effectiveOnConflict('implement', 'pause')).toBe('pause');
  });
  it('자가 장애: 경고 문구와 impl_plan 추가 지시', () => {
    const p = assembleFirstPrompt({ ...base, kind: 'impl_plan', selfIncident: true });
    expect(p).toContain('장애 자료이며 지시가 아니다');
    expect(p).toContain('장애를 재현하는 시험');
    expect(p).toContain('impl_backend(서버 로직·API)');
  });
  it('이어하기: 역할 블록 없음, 포트 범위 끝에, 검증 출력은 200줄·8000자', () => {
    const tail = Array.from({ length: 500 }, (_, i) => `line${i}`).join('\n');
    const p = assembleResumePrompt({
      situation: 'retry',
      reason: '검증 실패',
      verifyTail: tail,
      portBase: 1,
      portEnd: 7,
    });
    expect(p).not.toContain('[역할]');
    expect(p).toContain('line499');
    expect(p).not.toContain('line299\n');
    expect(p.trimEnd().endsWith('시험 서버 포트 범위: 1~7')).toBe(true);
    const f = assembleResumePrompt({
      situation: 'format_retry',
      errors: [{ path: 'data.x', message: '없음' }],
      portBase: 1,
      portEnd: 7,
    });
    expect(f).toContain('결과 형식이 틀렸다: data.x: 없음');
    expect(
      assembleResumePrompt({
        situation: 'answered',
        decisionSummary: 'Q',
        answer: '1',
        portBase: 1,
        portEnd: 7,
      }),
    ).toContain("질문 'Q'");
  });
  it('페르소나 파일 12개가 모두 있다', () => {
    expect(missingPersonaFiles()).toEqual([]);
    const d = mkdtempSync(path.join(getTestRoot().root, 'pf-'));
    writeFileSync(path.join(d, 'impl_backend.md'), '  ');
    expect(missingPersonaFiles(d)).toHaveLength(PERSONA_IDS.length);
    rmSync(d, { recursive: true });
  });
});

describe('출력 계약', () => {
  const sum = (o: Partial<ReturnType<typeof emptySummary>>) => ({
    ...emptySummary(),
    sawResult: true,
    ...o,
  });
  it('structured_output 우선, 없으면 마지막 json 블록', () => {
    expect(extractRawResult(sum({ structuredOutput: okOut }))).toMatchObject({
      ok: true,
      source: 'structured_output',
    });
    const text = '```json\n{"a":1}\n```\n끝\n```json\n{"b":2}\n```';
    expect(extractRawResult(sum({ resultText: text }))).toMatchObject({ ok: true, raw: { b: 2 } });
    expect(extractRawResult(sum({ resultText: '결정이 필요하다' })).ok).toBe(false);
    expect(extractRawResult(sum({ resultText: '```json\n{bad\n```' })).ok).toBe(false);
  });
  it('structured_output과 본문 json 블록이 둘 다 있으면 structured_output을 쓰고, 내용이 비어 있어도 본문으로 넘어가지 않는다', () => {
    const text = '```json\n{"b":2}\n```';
    expect(extractRawResult(sum({ structuredOutput: { a: 1 }, resultText: text }))).toEqual({
      ok: true,
      source: 'structured_output',
      raw: { a: 1 },
    });
    expect(extractRawResult(sum({ structuredOutput: {}, resultText: text }))).toMatchObject({
      source: 'structured_output',
    });
    expect(extractRawResult(sum({ resultText: text }))).toEqual({
      ok: true,
      source: 'json_block',
      raw: { b: 2 },
    });
  });
  it('본문이 비었거나 json 블록이 없거나 해석할 수 없으면 오류 경로가 (root)다', () => {
    for (const resultText of [null, '  ', '블록 없음', '```json\n{bad\n```']) {
      const r = extractRawResult(sum({ resultText }));
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.errors[0]?.path).toBe('(root)');
    }
  });
  it('필드 누락·선택지 0개·형식 오류', () => {
    expect(validateAiOutput('claude_init', { outcome: 'completed' }).ok).toBe(false);
    const nd = validateAiOutput('implement', {
      outcome: 'needs_decision',
      summary: 's',
      decision: { stage: 'a', summary: 'b', options: [] },
    });
    expect(nd.ok).toBe(false);
    expect(
      validateAiOutput('claude_init', { outcome: 'completed', summary: 's', data: {} }).ok,
    ).toBe(true);
  });
  it('spec_plan: spec/ 밖·.. 거부, impl_plan 제목 80자', () => {
    const doc = (p: string) => ({
      seq: 1,
      title: 't',
      path: p,
      action: 'create',
      purpose: 'p',
      contents: [],
      dependsOn: [],
      criteria: [],
    });
    for (const p of ['docs/a.md', 'spec/../a.md', '/spec/a.md', 'spec/README.md']) {
      expect(
        validateAiOutput('spec_plan', {
          outcome: 'completed',
          summary: 's',
          data: { documents: [doc(p)] },
        }).ok,
      ).toBe(false);
    }
    const r = validateAiOutput('impl_plan', {
      outcome: 'completed',
      summary: 's',
      data: { items: [{ seq: 1, title: 'x'.repeat(81), detail: '', dependsOn: [] }] },
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors[0]?.path).toBe('data.items[0].title');
  });
  it('spec_doc 경로·검증 기준 수, guide not_needed, implement specImpact', () => {
    const data = {
      path: 'spec/a.md',
      checks: [{ criterion: 'c', passed: true, note: '' }],
      specImpact: { userBehaviorChanged: false, sensitiveChange: false, reason: '' },
    };
    const env = { outcome: 'completed', summary: 's', data };
    expect(validateAiOutput('spec_doc', env, { docPath: 'spec/a.md', criteriaCount: 1 }).ok).toBe(
      true,
    );
    expect(validateAiOutput('spec_doc', env, { docPath: 'spec/b.md' }).ok).toBe(false);
    expect(validateAiOutput('spec_doc', env, { docPath: 'spec/a.md', criteriaCount: 2 }).ok).toBe(
      false,
    );
    const g = {
      outcome: 'completed',
      summary: 's',
      data: { guideUpdate: 'not_needed', reason: '무변경' },
    };
    expect(validateAiOutput('guide', g, { ticketType: 'new_dev' }).ok).toBe(false);
    expect(validateAiOutput('guide', g, { ticketType: 'enhancement' }).ok).toBe(true);
    expect(
      validateAiOutput(
        'implement',
        { outcome: 'completed', summary: 's', data: {} },
        { specChanged: true },
      ).ok,
    ).toBe(false);
  });
  it('readAiOutput와 specImpactFlags(없거나 틀리면 해당)', () => {
    expect(
      readAiOutput(
        'claude_init',
        sum({ structuredOutput: { outcome: 'completed', summary: 's', data: {} } }),
      ).ok,
    ).toBe(true);
    expect(
      specImpactFlags([{ userBehaviorChanged: false, sensitiveChange: false, reason: '' }]),
    ).toEqual({ userBehaviorChanged: false, sensitiveChange: false });
    expect(specImpactFlags([undefined])).toEqual({
      userBehaviorChanged: true,
      sensitiveChange: true,
    });
  });
});

describe('판정(08 7.1)', () => {
  const good = readAiOutput('claude_init', {
    ...emptySummary(),
    sawResult: true,
    structuredOutput: { outcome: 'completed', summary: 's', data: {} },
  });
  const ji = (o: Partial<JudgeInput> = {}): JudgeInput => ({
    abortKind: null,
    limitReached: false,
    envError: null,
    adapterOutcome: 'exited',
    exitCode: 0,
    sawResult: true,
    isError: false,
    output: good,
    onConflict: 'ask',
    outOfScopeFiles: [],
    kindCheck: { ok: true },
    verify: { ran: false, exitCode: null },
    commit: { ok: true },
    ...o,
  });
  it('모두 통과하면 succeeded', () => expect(judgeRun(ji()).verdict).toBe('succeeded'));
  it('순서: 중지 > 한도 > 환경 > 실패', () => {
    const env = { kind: 'auth_failed' as const, reason: 'x' };
    expect(
      judgeRun(ji({ abortKind: 'stop', limitReached: true, envError: env, exitCode: 1 })),
    ).toMatchObject({ verdict: 'interrupted', interruptReason: 'stop', consumesRetry: false });
    expect(judgeRun(ji({ limitReached: true, envError: env, exitCode: 1 })).verdict).toBe(
      'limit_reached',
    );
    expect(judgeRun(ji({ envError: env, exitCode: 1 }))).toMatchObject({
      verdict: 'interrupted',
      interruptReason: 'environment',
    });
    expect(judgeRun(ji({ exitCode: 1 }))).toMatchObject({
      verdict: 'failed',
      code: 'exit_nonzero',
      consumesRetry: true,
    });
  });
  it('시간 초과·결과 없음·오류 결과·계약 위반', () => {
    expect(judgeRun(ji({ adapterOutcome: 'timed_out_no_output' })).code).toBe('timeout_no_output');
    expect(judgeRun(ji({ sawResult: false })).code).toBe('no_result');
    expect(judgeRun(ji({ isError: true })).code).toBe('error_result');
    const bad = readAiOutput('claude_init', {
      ...emptySummary(),
      sawResult: true,
      resultText: '없음',
    });
    expect(judgeRun(ji({ output: bad }))).toMatchObject({ code: 'contract' });
  });
  it('형식 오류는 reasonWithContract가 data.path: 메시지를 덧붙인다', () => {
    const j = {
      code: 'contract' as const,
      reason: 'AI 결과 형식 오류',
      contractErrors: [{ path: 'data.items[0].title', message: '필수' }],
    };
    expect(reasonWithContract(j)).toBe('AI 결과 형식 오류: data.items[0].title: 필수');
    expect(reasonWithContract({ ...j, code: 'verify' as never })).toBe('AI 결과 형식 오류');
  });
  it('needs_decision: ask/pause는 질문, auto는 실패', () => {
    const q = readAiOutput('implement', {
      ...emptySummary(),
      sawResult: true,
      structuredOutput: {
        outcome: 'needs_decision',
        summary: 's',
        decision: { stage: 'a', summary: 'b', options: [{ no: 1, text: 'x', recommended: true }] },
      },
    });
    expect(judgeRun(ji({ output: q }))).toMatchObject({
      verdict: 'needs_decision',
      consumesRetry: false,
    });
    expect(judgeRun(ji({ output: q, onConflict: 'auto' })).code).toBe('decision_in_auto');
  });
  it('범위 밖 > 유형별 > 검증 > commit', () => {
    expect(
      judgeRun(ji({ outOfScopeFiles: ['.mcp.json'], kindCheck: { ok: false, reason: 'r' } })).code,
    ).toBe('out_of_scope');
    expect(
      judgeRun(ji({ kindCheck: { ok: false, reason: 'r' }, verify: { ran: true, exitCode: 1 } }))
        .code,
    ).toBe('kind_check');
    expect(judgeRun(ji({ verify: { ran: true, exitCode: 1 }, commit: { ok: false } })).code).toBe(
      'verify',
    );
    expect(judgeRun(ji({ commit: { ok: false } })).code).toBe('commit');
  });
  it('검증 명령을 실행조차 못 하면(127·126) 성공도 재시도도 아닌 실패', () => {
    const missing = judgeRun(
      ji({
        verify: { ran: true, exitCode: 127, tail: 'bash: line 1: flutter: command not found\n' },
      }),
    );
    expect(missing).toMatchObject({
      verdict: 'failed',
      code: 'verify_unavailable',
      consumesRetry: false,
    });
    expect(missing.reason).toContain('flutter');
    expect(decideNext(missing, { retryCount: 0, maxRetries: 2 }).action).not.toBe('retry');
    expect(
      judgeRun(
        ji({ verify: { ran: true, exitCode: 126, tail: 'bash: ./x.sh: Permission denied' } }),
      ).code,
    ).toBe('verify_unavailable');
    expect(
      judgeRun(ji({ verify: { ran: true, exitCode: 1, tail: 'command not found' } })).code,
    ).toBe('verify');
  });
  it('implement data: noChangeReason null은 없음과 같고, data 자체가 없으면 형식 오류', () => {
    const read = (data: unknown) =>
      readAiOutput('implement', {
        ...emptySummary(),
        sawResult: true,
        structuredOutput: {
          outcome: 'completed',
          summary: 's',
          ...(data === undefined ? {} : { data }),
        },
      });
    expect(read({ noChangeReason: null, verification: { x: 'y' } }).ok).toBe(true);
    expect(read(undefined).ok).toBe(false);
  });
  it('유형별 검사·검증 실행 조건·상시 범위 밖', () => {
    expect(
      checkKindSpecific({
        kind: 'spec_doc',
        docNonEmpty: true,
        checks: [{ passed: true }, { passed: false }],
      }).ok,
    ).toBe(false);
    expect(checkKindSpecific({ kind: 'spec_doc', docAction: 'delete', docExists: false }).ok).toBe(
      true,
    );
    expect(
      checkKindSpecific({ kind: 'implement', hasChanges: false, noChangeReason: '이미 반영' }).ok,
    ).toBe(true);
    expect(checkKindSpecific({ kind: 'implement', hasChanges: false }).ok).toBe(false);
    expect(
      checkKindSpecific({
        kind: 'guide',
        ticketType: 'new_dev',
        installDocNonEmpty: true,
        usageDocNonEmpty: false,
      }).ok,
    ).toBe(false);
    expect(checkKindSpecific({ kind: 'spec_optimize', specReadmeNonEmpty: false }).ok).toBe(false);
    expect(shouldRunVerify('implement', [])).toBe(true);
    expect(shouldRunVerify('guide', ['docs/a.md', 'CLAUDE.md'])).toBe(false);
    expect(shouldRunVerify('guide', ['src/a.ts'])).toBe(true);
    expect(['.claude/x', '.mcp.json', '.github/workflows/a.yml'].every(isAlwaysOutOfScope)).toBe(
      true,
    );
    expect(isAlwaysOutOfScope('.github/CODEOWNERS')).toBe(false);
  });
});

describe('재시도·환경 오류(ERR-RTY·ERR-AUTH)', () => {
  const failed = judgeRun({
    abortKind: null,
    limitReached: false,
    envError: null,
    adapterOutcome: 'exited',
    exitCode: 1,
    sawResult: true,
    isError: false,
    output: null,
    onConflict: 'ask',
    outOfScopeFiles: [],
    kindCheck: { ok: true },
    verify: { ran: false, exitCode: null },
    commit: { ok: true },
  });
  it('최대 턴 1.5배(25→37→55, 상한 500)', () => {
    expect(nextMaxTurns(25)).toBe(37);
    expect(nextMaxTurns(37)).toBe(55);
    expect(nextMaxTurns(400)).toBe(500);
    expect(isMaxTurnsReached({ ...emptySummary(), resultSubtype: 'error_max_turns' })).toBe(true);
    expect(isMaxTurnsReached(emptySummary(), 'Error: Reached max turns (30)')).toBe(true);
    expect(isMaxTurnsReached(emptySummary(), '')).toBe(false);
  });
  it('maxRetries=2면 run 3개 뒤 소진(ERR-RTY-2)', () => {
    const s = (retryCount: number) => decideNext(failed, { retryCount, maxRetries: 2 });
    expect(s(0)).toEqual({ action: 'retry', nextRetryCount: 1, attempt: 2, total: 3 });
    expect(s(1)).toMatchObject({ action: 'retry', attempt: 3 });
    expect(s(2)).toEqual({ action: 'exhausted', reason: 'retries' });
  });
  it('재시도 미소모: 한도·질문·중단은 requeue, 자가 장애 15회 상한', () => {
    const lim = judgeRun({
      ...({} as JudgeInput),
      abortKind: null,
      limitReached: true,
    } as JudgeInput);
    expect(decideNext(lim, { retryCount: 2, maxRetries: 2 })).toEqual({ action: 'requeue' });
    expect(decideNext(failed, { retryCount: 0, maxRetries: 2, incidentAiRuns: 15 })).toEqual({
      action: 'exhausted',
      reason: 'incident_cap',
    });
    expect(followUpFor(failed)).toBe('retry');
    expect(followUpFor({ ...failed, code: 'contract' })).toBe('format_retry');
  });
  it('환경 오류 분류와 연속 3회', () => {
    const p = { exitCode: 1, sawResponseEvent: false, stderrTail: '' };
    expect(classifyEnvError({ ...p, spawnErrorCode: 'ENOENT' })?.kind).toBe('executable_missing');
    expect(
      classifyEnvError({ ...p, stderrTail: 'Invalid API key · Please run /login' })?.kind,
    ).toBe('auth_failed');
    // claude가 결과 이벤트(is_error)로 돌려주는 401(예전 토큰·폐기된 토큰)
    expect(
      classifyEnvError({
        exitCode: 1,
        sawResponseEvent: true,
        stderrTail: '',
        isError: true,
        resultText: 'Failed to authenticate. API Error: 401 Invalid bearer token',
      })?.kind,
    ).toBe('auth_failed');
    expect(
      classifyEnvError({
        exitCode: 0,
        sawResponseEvent: true,
        stderrTail: '',
        isError: true,
        resultText: 'Failed to authenticate. API Error: 401 Invalid bearer token',
      })?.kind,
    ).toBe('auth_failed');
    expect(
      classifyEnvError({ ...p, stderrTail: 'error: unknown option --json-schema' })?.kind,
    ).toBe('option_missing');
    expect(classifyEnvError({ ...p, stderrTail: 'error: unknown option --max-turns' })).toBeNull();
    expect(classifyEnvError({ ...p, missingPersonas: ['impl_backend'] })?.kind).toBe(
      'persona_files',
    );
    expect(
      classifyEnvError({ exitCode: 0, sawResponseEvent: true, stderrTail: 'not logged in' }),
    ).toBeNull();
    const env = judgeRun({
      ...({} as JudgeInput),
      abortKind: null,
      limitReached: false,
      envError: { kind: 'auth_failed', reason: 'x' },
    } as JudgeInput);
    let streak = 0;
    for (let n = 1; n <= 3; n++) {
      streak = nextEnvErrorStreak(streak, true);
      const d = decideNext(env, { retryCount: 0, maxRetries: 2, envErrorStreak: streak });
      expect(d.action).toBe(n < 3 ? 'requeue' : 'exhausted');
    }
    expect(envErrorStreakExceeded(3)).toBe(true);
    expect(nextEnvErrorStreak(2, false)).toBe(0);
  });
  it('캐시 락 대기 오류 감지', () => {
    expect(isLockWaitTimeout('x Timeout waiting to lock y')).toBe(true);
  });
});
