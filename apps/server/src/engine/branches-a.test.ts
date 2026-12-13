import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { emptySummary } from '../adapters/ai/stream-parser.js';
import { createComment, answerDecisionRequest } from '../db/repos/index.js';
import { makeKit, nullLog } from '../../test/harness/queue-kit.js';
import {
  appendDecisionEntry,
  createQuestion,
  findAnswerContext,
  writeDecisionRecord,
} from './decision.js';
import { checkKindSpecific, judgeRun, type JudgeInput } from './judge.js';
import { computeResumeAt } from './limit-reset.js';
import { LimitCoordinator } from './limit-wait.js';
import { isBudgetExceeded, usageOfRun, type UsageRecord } from './usage.js';
import { readAiOutput } from './output-contract.js';

const M = 60_000;
const NOW = Date.UTC(2026, 11, 11, 0, 0, 0);

describe('usage 분기', () => {
  const sum = { ...emptySummary(), costUsd: 1, sawResponseEvent: true, turns: 3 };
  it('누적 보고 + 이전 값 없음/일부 null', () => {
    const prev: UsageRecord = { costUsd: null, turns: null, model: null, usage: null };
    const cur = {
      ...sum,
      usage: { inputTokens: 5, outputTokens: null, cacheCreationTokens: 1, cacheReadTokens: 2 },
    };
    const r = usageOfRun(cur, null, { cumulative: true, previous: prev });
    expect(r.costUsd).toBe(1);
    expect(r.usage).toEqual({
      inputTokens: 5,
      outputTokens: null,
      cacheCreationTokens: 1,
      cacheReadTokens: 2,
    });
    const r2 = usageOfRun({ ...sum, usage: null }, 'm', {
      cumulative: true,
      previous: { costUsd: 0.4, turns: 1, model: 'm', usage: null },
    });
    expect(r2.usage).toBeNull();
    expect(r2.costUsd).toBeCloseTo(0.6);
    expect(
      usageOfRun({ ...sum, costUsd: null }, 'm', { cumulative: true, previous: prev }).costUsd,
    ).toBeNull();
    expect(usageOfRun({ ...sum, sawResponseEvent: false }, null).turns).toBeNull();
  });
  it('예산 초과 감지 경로', () => {
    expect(isBudgetExceeded({ ...emptySummary(), resultSubtype: 'error_max_budget_usd' })).toBe(
      true,
    );
    expect(
      isBudgetExceeded({ ...emptySummary(), isError: true, resultText: 'Exceeded max budget' }),
    ).toBe(true);
    expect(isBudgetExceeded({ ...emptySummary(), isError: true, resultText: null })).toBe(false);
    expect(
      isBudgetExceeded({ ...emptySummary(), isError: false, resultText: 'budget exceeded' }),
    ).toBe(false);
    expect(isBudgetExceeded(emptySummary(), 'budget limit exceeded')).toBe(true);
  });
});

describe('limit-reset 분기', () => {
  it('시간 단위·시간대·날짜 형식', () => {
    expect(computeResumeAt('retry-after: 2 hours', NOW).resumeAt).toBe(NOW + 2 * 3_600_000 + M);
    expect(computeResumeAt('retry after 30', NOW).resumeAt).toBe(NOW + 30_000 + M);
    expect(computeResumeAt('usage limit reached|1700000000000', NOW).resumeAt).toBe(NOW + M);
    expect(computeResumeAt('resets 3pm (Nowhere/Invalid)', NOW).kind).toBe('clock');
    expect(computeResumeAt('resets 3pm', NOW).kind).toBe('clock');
    expect(computeResumeAt('resets 13pm (UTC)', NOW).kind).toBe('unknown');
    expect(computeResumeAt('resets 3:75pm (UTC)', NOW).kind).toBe('unknown');
    expect(computeResumeAt('resets Foo 5, 3pm (UTC)', NOW).kind).toBe('unknown');
    const dated = computeResumeAt('resets Dec 20, 3pm (UTC)', NOW);
    expect(dated.resumeAt).toBe(Date.UTC(2026, 11, 20, 15) + M);
    const past = computeResumeAt('resets Dec 1 at 3:30pm (UTC)', NOW);
    expect(past.resumeAt).toBe(Date.UTC(2027, 11, 1, 15, 30) + M);
    const tomorrow = computeResumeAt('resets 12am (UTC)', NOW);
    expect(tomorrow.resumeAt).toBe(Date.UTC(2026, 11, 12, 0) + M);
  });
});

describe('limit-wait 분기', () => {
  it('release: 열린 사건 없음 / 아직 이전', async () => {
    const k = await makeKit();
    const co = new LimitCoordinator({ repo: k.repo, clock: k.clock, log: nullLog });
    expect(co.release()).toBe(false);
    const job = k.running(k.job(k.ticket(k.project().id))).job;
    co.handle(job, { sourceText: 'retry after 10 minutes', timeText: 'retry after 10 minutes' });
    expect(co.release()).toBe(false);
    co.handle(job, { sourceText: 'retry after 20 minutes', timeText: 'retry after 20 minutes' });
    co.stop();
  });
});

describe('decision 분기', () => {
  const entry = {
    date: '2026-12-13',
    ticketKey: 'T-1',
    summary: 's',
    answer: 'a',
    answeredBy: undefined,
  };
  it('덧붙임 구분자', () => {
    const e = (x: string) => appendDecisionEntry(x, { ...entry, summary: x.length + 'n' });
    expect(e('# t')).toContain('# t\n\n##');
    expect(e('# t\n')).toContain('# t\n\n##');
    expect(e('# t\n\n')).toContain('# t\n\n##');
  });
  it('writeDecisionRecord: ENOENT 외 오류는 던진다', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'dec-'));
    writeFileSync(path.join(dir, 'decisions.md'), '# x\n');
    await expect(writeDecisionRecord(path.join(dir, 'decisions.md'), entry)).rejects.toThrow();
    expect(readFileSync(path.join(dir, 'decisions.md'), 'utf8')).toBe('# x\n');
  });
  it('findAnswerContext: 자유 입력 답변·코멘트 없음', async () => {
    const k = await makeKit();
    const t = k.ticket(k.project().id);
    const { job } = k.running(k.job(t));
    const q = createQuestion(k.repo, {
      job,
      decision: {
        stage: 's',
        summary: 'sum',
        options: [{ no: 1, text: 'a', recommended: true }],
      },
      mode: 'ask',
    });
    const c = createComment(k.repo, {
      ticketId: t.id,
      author: 'admin',
      kind: 'answer',
      body: '자유 답변',
      source: 'web',
    }).comment;
    answerDecisionRequest(k.repo, q.request.id, { answerCommentId: c.id, selectedOption: null });
    expect(findAnswerContext(k.repo, t.id)?.answerLabel).toBe('자유 답변');
  });
});

describe('judge 분기', () => {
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
  it('시간 초과·중단·결과 없음', () => {
    expect(judgeRun(ji({ adapterOutcome: 'timed_out_run' })).code).toBe('timeout_run');
    expect(judgeRun(ji({ adapterOutcome: 'aborted' })).interruptReason).toBe('server');
    expect(judgeRun(ji({ output: null })).code).toBe('no_result');
    expect(judgeRun(ji({ commit: { ok: false } })).reason).toBe('commit 실패');
  });
  it('유형별 성공 조건', () => {
    expect(checkKindSpecific({ kind: 'spec_doc', docAction: 'delete', docExists: true }).ok).toBe(
      false,
    );
    expect(checkKindSpecific({ kind: 'spec_doc', docAction: 'delete', docExists: false }).ok).toBe(
      true,
    );
    expect(checkKindSpecific({ kind: 'spec_doc', docNonEmpty: false }).ok).toBe(false);
    expect(checkKindSpecific({ kind: 'spec_doc', docNonEmpty: true }).ok).toBe(true);
    expect(
      checkKindSpecific({ kind: 'spec_doc', docNonEmpty: true, checks: [{ passed: false }] }).ok,
    ).toBe(false);
    expect(checkKindSpecific({ kind: 'spec_optimize', specReadmeNonEmpty: true }).ok).toBe(true);
    expect(checkKindSpecific({ kind: 'spec_optimize' }).ok).toBe(false);
    const enh = { kind: 'guide' as const, ticketType: 'enhancement' };
    expect(checkKindSpecific({ ...enh, hasChanges: true }).ok).toBe(true);
    expect(checkKindSpecific({ ...enh, guideUpdate: 'not_needed' }).ok).toBe(true);
    expect(checkKindSpecific(enh).ok).toBe(false);
    expect(
      checkKindSpecific({ kind: 'guide', installDocNonEmpty: true, usageDocNonEmpty: true }).ok,
    ).toBe(true);
    expect(checkKindSpecific({ kind: 'guide' }).ok).toBe(false);
    expect(checkKindSpecific({ kind: 'claude_init', claudeMdNonEmpty: true }).ok).toBe(true);
    expect(checkKindSpecific({ kind: 'import_claude_md' }).ok).toBe(false);
  });
});
