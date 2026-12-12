import { describe, expect, it } from 'vitest';
import { StreamJsonParser } from '../adapters/ai/stream-parser.js';
import {
  getJob,
  getOpenLimitEvent,
  listJobsByState,
  markJobWaiting,
  retargetWaitingJob,
  resumeJob,
} from '../db/repos/index.js';
import { makeKit, nullLog } from '../../test/harness/queue-kit.js';
import { detectLimit } from './limit-detect.js';
import { computeResumeAt } from './limit-reset.js';
import { LimitCoordinator } from './limit-wait.js';
import { buildResultJson, isBudgetExceeded, usageOfRun } from './usage.js';
import { judgeRun, type JudgeInput } from './judge.js';

const M = 60_000;
const NOW = Date.UTC(2026, 11, 11, 0, 0, 0); // 2026-12-11 09:00 KST

describe('한도 감지 (08 8.1절)', () => {
  it('구조화 표시가 있으면 우선한다', () => {
    const d = detectLimit({
      structuredHint: 'rate limit rejected',
      endedInError: false,
      stderr: '',
    });
    expect(d).toMatchObject({ reached: true, source: 'structured' });
  });
  it('정상 종료 run의 본문 "rate limit" 문구는 한도가 아니다', () => {
    const d = detectLimit({
      endedInError: false,
      stderr: 'usage limit reached',
      errorResultText: null,
    });
    expect(d.reached).toBe(false);
  });
  it('오류 종료 run의 stderr·오류 결과 본문에는 정규식을 적용한다(대소문자 무시)', () => {
    expect(
      detectLimit({ endedInError: true, stderr: 'x\nUsage Limit Reached|1749924000\ny' }),
    ).toMatchObject({
      reached: true,
      source: 'text',
      sourceText: 'Usage Limit Reached|1749924000',
    });
    expect(
      detectLimit({ endedInError: true, stderr: '', errorResultText: 'Error: 429 too many' })
        .reached,
    ).toBe(true);
    expect(detectLimit({ endedInError: true, stderr: 'build failed' }).reached).toBe(false);
  });
  it('일치한 줄은 500자로 자르고 비밀값을 가린다', () => {
    const line = `weekly limit ${'a'.repeat(900)} SECRET-VALUE`;
    const d = detectLimit({
      endedInError: true,
      stderr: line,
      mask: (s) => s.replace('SECRET', '***'),
    });
    expect(d.sourceText?.length).toBe(500);
  });
  it('스트림 파서가 거부된 rate_limit_event·429 오류 결과를 구조화 표시로 읽는다', () => {
    const p = new StreamJsonParser();
    p.write(
      '{"type":"rate_limit_event","rate_limit_info":{"status":"rejected","resetsAt":1749924000}}\n',
    );
    expect(p.end().limitHint).toBe('usage limit reached|1749924000');
    const q = new StreamJsonParser();
    q.write('{"type":"rate_limit_event","rate_limit_info":{"status":"allowed"}}\n');
    q.write('{"type":"result","is_error":true,"api_error_status":429,"result":"slow down"}\n');
    expect(q.end().limitHint).toBe('slow down');
    const r = new StreamJsonParser();
    r.write('{"type":"result","is_error":false,"result":"rate limit 설명"}\n');
    expect(r.end().limitHint).toBeNull();
  });
});

describe('해제 시각 계산 (08 8.2절)', () => {
  it('1. epoch 초(+60초). 지난 값이면 지금 기준', () => {
    const at = NOW / 1000 + 600;
    expect(computeResumeAt(`usage limit reached|${at}`, NOW)).toEqual({
      resumeAt: NOW + 10 * M + M,
      kind: 'epoch',
    });
    expect(computeResumeAt('usage limit reached|1700000000', NOW).resumeAt).toBe(NOW + M);
  });
  it('2. retry-after: 단위 없으면 초', () => {
    expect(computeResumeAt('retry-after: 120', NOW)).toEqual({
      resumeAt: NOW + 3 * M,
      kind: 'retry_after',
    });
    expect(computeResumeAt('Please retry after 5 minutes', NOW).resumeAt).toBe(NOW + 6 * M);
  });
  it('3. resets 3pm (Asia/Seoul): 오늘 15:00 KST + 60초', () => {
    // NOW = 09:00 KST
    const r = computeResumeAt('Claude usage limit. resets 3pm (Asia/Seoul)', NOW);
    expect(r.kind).toBe('clock');
    expect(r.resumeAt).toBe(Date.UTC(2026, 11, 11, 6, 0, 0) + M);
  });
  it('3. 이미 지난 시각이면 날짜가 없을 때 +1일', () => {
    const r = computeResumeAt('resets 8am (Asia/Seoul)', NOW);
    expect(r.resumeAt).toBe(Date.UTC(2026, 11, 11, 23, 0, 0) + M);
  });
  it('3. 날짜가 있으면 그 날짜, 지났으면 +1년', () => {
    expect(computeResumeAt('resets at Dec 12, 9:30am (Asia/Seoul)', NOW).resumeAt).toBe(
      Date.UTC(2026, 11, 12, 0, 30, 0) + M,
    );
    expect(computeResumeAt('resets Dec 1, 9:30am (Asia/Seoul)', NOW).resumeAt).toBe(
      Date.UTC(2027, 11, 1, 0, 30, 0) + M,
    );
  });
  it('3. 12am·12pm 처리와 알 수 없는 시간대는 호스트 시간대로', () => {
    expect(computeResumeAt('resets 12pm (UTC)', NOW).resumeAt).toBe(Date.UTC(2026, 11, 11, 12) + M);
    expect(computeResumeAt('resets 12am (UTC)', NOW).resumeAt).toBe(Date.UTC(2026, 11, 12, 0) + M);
    expect(computeResumeAt('resets 3pm (Nowhere/Land)', NOW).kind).toBe('clock');
  });
  it('4. 해석 불가면 15분 + 60초(ERR-LIM-2)', () => {
    expect(computeResumeAt('rate_limit_error', NOW)).toEqual({
      resumeAt: NOW + 16 * M,
      kind: 'unknown',
    });
  });
});

async function scene(max = 24) {
  const k = await makeKit();
  k.clock.advance(0);
  const p = k.project();
  const released: string[] = [];
  const woke: number[] = [];
  const co = new LimitCoordinator({
    repo: k.repo,
    clock: k.clock,
    log: nullLog,
    maxLimitWaits: () => max,
    hooks: {
      onLimitReleased: (j) => {
        released.push(j.id);
        resumeJob(k.repo, j.id);
      },
      wake: () => woke.push(1),
    },
  });
  const jobFor = () => k.running(k.job(k.ticket(p.id))).job;
  return { k, p, co, released, woke, jobFor };
}
const det = (t: string) => ({ sourceText: t, timeText: t });

describe('TS-LIM 한도 대기·재개 (08 8.3절, ERR-LIM-1~4)', () => {
  it('ERR-LIM-1: 사건을 열고 대기 횟수+1, 해제 시각에 작업을 재개한다', async () => {
    const { k, co, released, woke, jobFor } = await scene();
    const job = jobFor();
    const h = co.handle(job, det('retry after 10 minutes'));
    expect(h).toMatchObject({ exhausted: false, waitCount: 1, eventCreated: true });
    expect(h.result).toEqual({
      status: 'waiting',
      reason: 'limit',
      notBeforeAt: k.clock.now() + 11 * M,
    });
    expect(getOpenLimitEvent(k.repo)?.resumeAt).toBe(h.resumeAt);
    markJobWaiting(k.repo, job.id, 'limit', { notBeforeAt: h.resumeAt }); // 실행기(applyResult)가 하는 일
    k.clock.advance(10 * M);
    expect(getOpenLimitEvent(k.repo)).toBeDefined();
    k.clock.advance(M);
    expect(getOpenLimitEvent(k.repo)).toBeUndefined();
    expect(released).toEqual([job.id]);
    expect(woke).toHaveLength(1);
    expect(getJob(k.repo, job.id)).toMatchObject({
      state: 'queued',
      retryCount: 0,
      limitWaitCount: 1,
    });
  });
  it('열린 사건이 있으면 해제 시각을 더 늦은 쪽으로 바꾸고 알림은 1회만 만든다', async () => {
    const { k, co, jobFor } = await scene();
    const a = co.handle(jobFor(), det('retry after 10 minutes'));
    const b = co.handle(jobFor(), det('retry after 30 minutes'));
    const c = co.handle(jobFor(), det('retry after 5 minutes'));
    expect([a.eventCreated, b.eventCreated, c.eventCreated]).toEqual([true, false, false]);
    expect(c.resumeAt).toBe(b.resumeAt);
    const n = k.h.sqlite
      .prepare("SELECT COUNT(*) c FROM notifications WHERE event='limit_started'")
      .get() as { c: number };
    expect(n.c).toBe(1);
  });
  it('ERR-LIM-2: 해석 불가는 15분+60초 뒤, 다시 한도면 대기 횟수가 늘어난다', async () => {
    const { k, co, jobFor } = await scene();
    const job = jobFor();
    const h1 = co.handle(job, det('rate_limit_error'));
    expect(h1.resetKind).toBe('unknown');
    k.clock.advance(16 * M);
    k.h.sqlite.prepare("UPDATE jobs SET state='running', wait_reason=NULL WHERE id=?").run(job.id);
    expect(co.handle(job, det('rate_limit_error')).waitCount).toBe(2);
  });
  it('ERR-LIM-3: 대기 횟수가 상한을 넘으면 action(조치 대기)', async () => {
    const { k, co, jobFor } = await scene(2);
    const job = jobFor();
    const step = () => {
      k.h.sqlite
        .prepare("UPDATE jobs SET state='running', wait_reason=NULL WHERE id=?")
        .run(job.id);
      return co.handle(job, det('retry after 1 minutes'));
    };
    expect(step().exhausted).toBe(false);
    expect(step().exhausted).toBe(false);
    const third = step();
    expect(third.exhausted).toBe(true);
    expect(third.result).toEqual({ status: 'waiting', reason: 'action', notBeforeAt: null });
  });
  it('ERR-LIM-3: maxLimitWaits=0이면 첫 도달에서 상한 초과', async () => {
    const { co, jobFor } = await scene(0);
    expect(co.handle(jobFor(), det('x')).exhausted).toBe(true);
  });
  it('열린 동안 사건이 AI 배정 차단 조건이 된다(스케줄러가 읽는 getOpenLimitEvent)', async () => {
    const { k, co, jobFor } = await scene();
    expect(getOpenLimitEvent(k.repo)).toBeUndefined();
    co.handle(jobFor(), det('retry after 1 minutes'));
    expect(getOpenLimitEvent(k.repo)).toBeDefined();
  });
  it('서버 재시작: arm()이 DB의 열린 사건으로 타이머를 다시 건다(대기 상태는 DB에만 있다)', async () => {
    const { k, p, co, jobFor } = await scene();
    const job = jobFor();
    const h = co.handle(job, det('retry after 10 minutes'));
    markJobWaiting(k.repo, job.id, 'limit', { notBeforeAt: h.resumeAt });
    co.stop();
    const again = new LimitCoordinator({ repo: k.repo, clock: k.clock, log: nullLog });
    again.arm();
    k.clock.advance(11 * M);
    expect(getOpenLimitEvent(k.repo)).toBeUndefined();
    expect(getJob(k.repo, job.id)?.state).toBe('queued'); // 기본 훅은 바로 queued로
    void p;
  });
  it('ERR-LIM-4: 대기 사유를 action으로 바꾼 작업(일시정지)은 해제돼도 재개하지 않는다', async () => {
    const { k, co, jobFor, released } = await scene();
    const job = jobFor();
    co.handle(job, det('retry after 1 minutes'));
    markJobWaiting(k.repo, job.id, 'limit');
    expect(retargetWaitingJob(k.repo, job.id, 'action')).toBe(true);
    k.clock.advance(2 * M);
    expect(released).toEqual([]);
    expect(listJobsByState(k.repo, 'waiting').map((j) => j.waitReason)).toEqual(['action']);
  });
});

describe('비용·토큰 기록 (08 9절)', () => {
  const parse = (lines: object[]) => {
    const p = new StreamJsonParser();
    for (const l of lines) p.write(`${JSON.stringify(l)}\n`);
    return p.end();
  };
  it('보고값을 기록하고 없는 항목은 null(0 아님)', () => {
    const s = parse([
      { type: 'system', model: 'claude-x' },
      {
        type: 'result',
        total_cost_usd: 0.42,
        num_turns: 3,
        usage: { input_tokens: 10, output_tokens: 5 },
      },
    ]);
    const rec = usageOfRun(s, 'req-model');
    expect(rec).toEqual({
      costUsd: 0.42,
      turns: 3,
      model: 'claude-x',
      usage: { inputTokens: 10, outputTokens: 5, cacheCreationTokens: null, cacheReadTokens: null },
    });
    expect(buildResultJson({ outcome: 'completed' }, rec)).toMatchObject({
      schemaVersion: 1,
      usage: rec.usage,
    });
  });
  it('이벤트에 비용·사용량이 없으면 null, 모델은 요청 값', () => {
    const rec = usageOfRun(parse([]), 'req-model');
    expect(rec).toEqual({ costUsd: null, turns: null, model: 'req-model', usage: null });
    expect(buildResultJson(null, rec)).toEqual({ schemaVersion: 1, output: null, usage: null });
  });
  it('누적 보고면 직전 run 값을 뺀다', () => {
    const cur = parse([
      { type: 'result', total_cost_usd: 1, usage: { input_tokens: 100, output_tokens: 40 } },
    ]);
    const prev = usageOfRun(
      parse([
        { type: 'result', total_cost_usd: 0.4, usage: { input_tokens: 60, output_tokens: 10 } },
      ]),
      null,
    );
    const rec = usageOfRun(cur, null, { cumulative: true, previous: prev });
    expect(rec.costUsd).toBeCloseTo(0.6);
    expect(rec.usage).toMatchObject({ inputTokens: 40, outputTokens: 30 });
  });
});

describe('ERR-LIM-5 예산 초과는 한도가 아니라 실패', () => {
  const parse = (o: object) => {
    const p = new StreamJsonParser();
    p.write(`${JSON.stringify(o)}\n`);
    return p.end();
  };
  it('error_max_budget_usd 결과를 예산 초과로 본다', () => {
    const s = parse({
      type: 'result',
      subtype: 'error_max_budget_usd',
      is_error: true,
      result: 'x',
    });
    expect(isBudgetExceeded(s)).toBe(true);
    expect(
      detectLimit({
        structuredHint: s.limitHint,
        endedInError: true,
        stderr: '',
        errorResultText: s.resultText,
      }).reached,
    ).toBe(false);
  });
  it('판정은 failed(재시도 소모)', () => {
    const base = {
      abortKind: null,
      limitReached: false,
      envError: null,
      adapterOutcome: 'exited',
      exitCode: 1,
      sawResult: true,
      isError: true,
      output: null,
      onConflict: 'ask',
      outOfScopeFiles: [],
      kindCheck: { ok: true },
      verify: { ran: false, exitCode: null },
      commit: { ok: true },
    } as JudgeInput;
    expect(judgeRun({ ...base, budgetExceeded: true })).toMatchObject({
      verdict: 'failed',
      code: 'budget',
      consumesRetry: true,
    });
  });
});
