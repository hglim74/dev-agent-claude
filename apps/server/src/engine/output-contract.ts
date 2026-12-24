import {
  SpecImpactSchema,
  parseAiOutput,
  type AiJobKind,
  type AiOutputEnvelope,
  type SpecImpact,
} from '@devserver/shared';
import type { StreamSummary } from '../adapters/ai/stream-parser.js';

// 08 6.4절: 결과는 스트림의 마지막 결과 이벤트에서만 읽는다. 구조화 출력 필드(`structured_output`)를 우선하고,
// 없으면 결과 본문의 마지막 ```json 블록을 읽는다(필드 이름은 확인 필요 → 파서 한 곳에서만 해석).
// JSON 해석 → 공통 구조 → 유형별 data 순으로 검증하고, 하나라도 실패하면 부분 적용하지 않는다.

export type ContractError = { path: string; message: string };

export type RawResult =
  | { ok: true; source: 'structured_output' | 'json_block'; raw: unknown }
  | { ok: false; errors: ContractError[] };

const JSON_BLOCK_RE = /```json[^\S\n]*\n([\s\S]*?)\n[^\S\n]*```/g;

/** 결과 이벤트에서 원본 JSON을 꺼낸다. */
export function extractRawResult(summary: StreamSummary): RawResult {
  if (summary.structuredOutput !== null && summary.structuredOutput !== undefined) {
    return { ok: true, source: 'structured_output', raw: summary.structuredOutput };
  }
  const text = summary.resultText;
  if (text === null || text.trim() === '') {
    return { ok: false, errors: [{ path: '(root)', message: '결과 본문이 없음' }] };
  }
  let last: string | null = null;
  for (const m of text.matchAll(JSON_BLOCK_RE)) last = m[1] ?? null;
  if (last === null) {
    return { ok: false, errors: [{ path: '(root)', message: 'json 코드 블록이 없음' }] };
  }
  try {
    return { ok: true, source: 'json_block', raw: JSON.parse(last) as unknown };
  } catch (e) {
    return {
      ok: false,
      errors: [{ path: '(root)', message: `JSON 해석 실패: ${(e as Error).message}` }],
    };
  }
}

/**
 * 계약 오류를 "path: message"로 이어 한 줄로 만든다(failureSummary·코멘트용).
 * 길이가 maxLen을 넘으면 `…`로 끝나도록 잘라 전체 길이를 maxLen 이하로 맞추고, 빈 목록이면 ''.
 */
export function summarizeContractErrors(errors: ContractError[], maxLen = 500): string {
  const text = errors.map((e) => `${e.path}: ${e.message}`).join('; ');
  if (text.length <= maxLen) return text;
  if (maxLen <= 0) return '';
  return `${text.slice(0, maxLen - 1)}…`;
}

export interface ContractContext {
  /** `spec_doc`: 계획 항목의 경로·작업·검증 기준 수 */
  docPath?: string;
  docAction?: 'create' | 'modify' | 'delete';
  criteriaCount?: number;
  /** `guide`: `not_needed`는 `enhancement`만 허용 */
  ticketType?: string;
  /** `implement`: 이 run이 `spec/`을 바꿨는가(변경 검사 뒤에 알 수 있어 호출자가 넘김) */
  specChanged?: boolean;
}

export type ValidatedOutput =
  | { ok: true; value: AiOutputEnvelope & { data?: unknown } }
  | { ok: false; errors: ContractError[] };

function normPath(p: string): string {
  return p
    .split('/')
    .filter((s) => s !== '' && s !== '.')
    .join('/');
}

/** 공통 구조·유형별 data 검증에 08 6.2절의 "추가 검증"을 더한다. 오류는 최대 20개. */
export function validateAiOutput(
  kind: AiJobKind,
  raw: unknown,
  ctx: ContractContext = {},
): ValidatedOutput {
  const parsed = parseAiOutput(kind, raw);
  if (!parsed.ok) return { ok: false, errors: parsed.errors.slice(0, 20) };
  const value = parsed.value as AiOutputEnvelope & { data?: unknown };
  if (value.outcome !== 'completed') return { ok: true, value };

  const errors: ContractError[] = [];
  const data = value.data as Record<string, unknown> | undefined;
  if (kind === 'spec_doc' && data) {
    if (ctx.docPath !== undefined && normPath(String(data.path)) !== normPath(ctx.docPath)) {
      errors.push({ path: 'data.path', message: `항목의 경로(${ctx.docPath})와 다름` });
    }
    if (ctx.docAction !== 'delete' && ctx.criteriaCount !== undefined) {
      const checks = Array.isArray(data.checks) ? data.checks.length : 0;
      if (checks < ctx.criteriaCount) {
        errors.push({
          path: 'data.checks',
          message: `검증 기준 ${ctx.criteriaCount}개보다 적음(${checks}개)`,
        });
      }
    }
  }
  if (
    kind === 'guide' &&
    data &&
    data.guideUpdate === 'not_needed' &&
    ctx.ticketType !== 'enhancement'
  ) {
    errors.push({ path: 'data.guideUpdate', message: 'not_needed는 enhancement에서만 허용' });
  }
  if (kind === 'implement' && ctx.specChanged && !(data && data.specImpact !== undefined)) {
    errors.push({ path: 'data.specImpact', message: 'spec/을 바꿨으면 specImpact가 필요함' });
  }
  return errors.length > 0 ? { ok: false, errors } : { ok: true, value };
}

/** 한 번에 결과 이벤트 → 검증까지. 실패하면 오류 목록(형식 재요청에 쓴다). */
export function readAiOutput(
  kind: AiJobKind,
  summary: StreamSummary,
  ctx: ContractContext = {},
): ValidatedOutput {
  const raw = extractRawResult(summary);
  if (!raw.ok) return raw;
  return validateAiOutput(kind, raw.raw, ctx);
}

/**
 * APC-4·5의 AI 판정(08 6.2절): 값이 없거나 형식이 틀리면 "해당"으로 본다.
 * 마지막 승인 이후 `spec/`을 바꾼 run들의 `specImpact`를 모두 넘긴다.
 */
export function specImpactFlags(impacts: readonly unknown[]): {
  userBehaviorChanged: boolean;
  sensitiveChange: boolean;
} {
  let userBehaviorChanged = false;
  let sensitiveChange = false;
  for (const raw of impacts) {
    const parsed = SpecImpactSchema.safeParse(raw);
    if (!parsed.success) {
      userBehaviorChanged = true;
      sensitiveChange = true;
      continue;
    }
    const v: SpecImpact = parsed.data;
    if (v.userBehaviorChanged) userBehaviorChanged = true;
    if (v.sensitiveChange) sensitiveChange = true;
  }
  return { userBehaviorChanged, sensitiveChange };
}
