import type { StreamSummary, TokenUsage } from '../adapters/ai/stream-parser.js';

// 08 9절(FR-ENG-11): 비용·토큰 기록. 값이 보고되지 않으면 `null`(0으로 쓰지 않는다).
// `runs.cost_usd`·`runs.turns`·`runs.model`은 열에, 토큰은 `runs.result_json.usage`에 둔다.

export interface RunResultJson {
  schemaVersion: 1;
  /** 6.1절 AI 출력 객체 또는 null */
  output: unknown;
  usage: TokenUsage | null;
}

export interface UsageRecord {
  costUsd: number | null;
  turns: number | null;
  model: string | null;
  usage: TokenUsage | null;
}

const sub = (a: number | null, b: number | null): number | null =>
  a === null ? null : Math.max(0, a - (b ?? 0));

/**
 * `--resume` run의 보고값이 세션 누적이면(계약 시험에서 확인) 직전 run 값을 뺀 값을 저장한다.
 * `previous`가 없거나 누적이 아니면 그대로 쓴다.
 */
export function usageOfRun(
  summary: StreamSummary,
  requestedModel: string | null,
  opts: { cumulative?: boolean; previous?: UsageRecord | null } = {},
): UsageRecord {
  const cur: UsageRecord = {
    costUsd: summary.costUsd,
    turns: summary.sawResponseEvent ? summary.turns : null,
    model: summary.model ?? requestedModel,
    usage: summary.usage,
  };
  const prev = opts.cumulative ? opts.previous : null;
  if (!prev) return cur;
  return {
    ...cur,
    costUsd: sub(cur.costUsd, prev.costUsd),
    usage: cur.usage
      ? {
          inputTokens: sub(cur.usage.inputTokens, prev.usage?.inputTokens ?? null),
          outputTokens: sub(cur.usage.outputTokens, prev.usage?.outputTokens ?? null),
          cacheCreationTokens: sub(
            cur.usage.cacheCreationTokens,
            prev.usage?.cacheCreationTokens ?? null,
          ),
          cacheReadTokens: sub(cur.usage.cacheReadTokens, prev.usage?.cacheReadTokens ?? null),
        }
      : null,
  };
}

export function buildResultJson(output: unknown, rec: Pick<UsageRecord, 'usage'>): RunResultJson {
  return { schemaVersion: 1, output: output ?? null, usage: rec.usage };
}

/** `finishRun`에 넘길 비용·턴·결과 필드. 실패·중단·한도 run도 보고된 값이 있으면 기록한다. */
export function finishRunUsageFields(
  rec: UsageRecord,
  output: unknown,
): { turns: number | null; costUsd: number | null; result: RunResultJson } {
  return { turns: rec.turns, costUsd: rec.costUsd, result: buildResultJson(output, rec) };
}

/** ERR-LIM-5: 호출당 예산(`maxBudgetUsd`) 초과는 한도가 아니라 실패다. */
export function isBudgetExceeded(summary: StreamSummary, stderr = ''): boolean {
  return (
    /budget/i.test(summary.resultSubtype ?? '') ||
    /max[-\s]?budget|budget (limit )?exceeded|exceeded.*budget/i.test(
      `${summary.isError ? (summary.resultText ?? '') : ''}\n${stderr}`,
    )
  );
}
export const BUDGET_EXCEEDED_MESSAGE = '호출당 예산을 초과했습니다.';
