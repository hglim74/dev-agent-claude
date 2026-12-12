// 08 4.1·4.3절: stream-json의 이벤트·필드 이름은 도움말에 없어 해석은 이 파일 한 곳에서만 한다.
// 알 수 없는 필드·JSON이 아닌 줄은 무시하고(로그에만 남는다) 알려진 필드만 느슨하게 읽는다.

export interface StreamSummary {
  sessionId: string | null;
  model: string | null;
  /** `result` 이벤트의 `num_turns`. 없으면 assistant 이벤트 수 */
  turns: number;
  costUsd: number | null;
  /** AI 응답(assistant·result) 이벤트를 하나라도 봤는가(--resume 실패 판별용, 08 4.4절) */
  sawResponseEvent: boolean;
  /** `result` 이벤트를 봤는가 */
  sawResult: boolean;
  isError: boolean;
  resultSubtype: string | null;
  /** `result` 이벤트의 `result` 문자열 */
  resultText: string | null;
  /** `--json-schema` 구조화 출력(`structured_output`). 없으면 null */
  structuredOutput: unknown;
  /** 마지막 도구 동작(예 `Edit`) */
  lastTool: string | null;
  nonJsonLines: number;
  /** 구조화된 한도 표시(8.1절 1번). `rate_limit_event`가 거부 상태이거나 결과 오류가 429·한도 코드를 담으면 그 설명 1줄. 필드 이름은 추정 */
  limitHint: string | null;
  /** 토큰 사용량(9절). 사용량 객체가 아예 없으면 null, 보고되지 않은 항목은 null */
  usage: TokenUsage | null;
}

export interface TokenUsage {
  inputTokens: number | null;
  outputTokens: number | null;
  cacheCreationTokens: number | null;
  cacheReadTokens: number | null;
}

export function emptySummary(): StreamSummary {
  return {
    sessionId: null,
    model: null,
    turns: 0,
    costUsd: null,
    sawResponseEvent: false,
    sawResult: false,
    isError: false,
    resultSubtype: null,
    resultText: null,
    structuredOutput: null,
    lastTool: null,
    nonJsonLines: 0,
    limitHint: null,
    usage: null,
  };
}

function numOrNull(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function readUsage(u: Record<string, unknown>): TokenUsage {
  return {
    inputTokens: numOrNull(u.input_tokens),
    outputTokens: numOrNull(u.output_tokens),
    cacheCreationTokens: numOrNull(u.cache_creation_input_tokens),
    cacheReadTokens: numOrNull(u.cache_read_input_tokens),
  };
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** 청크로 들어오는 stdout을 줄 단위로 읽어 요약을 갱신한다. */
export class StreamJsonParser {
  readonly summary: StreamSummary = emptySummary();
  private buf = '';
  private assistantEvents = 0;

  write(chunk: string): void {
    this.buf += chunk;
    for (;;) {
      const idx = this.buf.indexOf('\n');
      if (idx < 0) break;
      this.line(this.buf.slice(0, idx));
      this.buf = this.buf.slice(idx + 1);
    }
  }

  /** 입력 끝: 줄바꿈 없이 끝난 마지막 줄 처리 */
  end(): StreamSummary {
    if (this.buf.trim() !== '') this.line(this.buf);
    this.buf = '';
    if (!this.summary.sawResult) this.summary.turns = this.assistantEvents;
    return this.summary;
  }

  private line(raw: string): void {
    const text = raw.trim();
    if (text === '') return;
    let ev: unknown;
    try {
      ev = JSON.parse(text);
    } catch {
      this.summary.nonJsonLines++;
      return;
    }
    if (!isObject(ev)) {
      this.summary.nonJsonLines++;
      return;
    }
    const s = this.summary;
    if (typeof ev.session_id === 'string') s.sessionId = ev.session_id;
    switch (ev.type) {
      case 'system':
        if (typeof ev.model === 'string') s.model = ev.model;
        break;
      case 'assistant': {
        s.sawResponseEvent = true;
        this.assistantEvents++;
        const content = isObject(ev.message) ? ev.message.content : null;
        if (Array.isArray(content)) {
          for (const block of content) {
            if (isObject(block) && block.type === 'tool_use' && typeof block.name === 'string') {
              s.lastTool = block.name;
            }
          }
        }
        if (!s.sawResult) s.turns = this.assistantEvents;
        break;
      }
      case 'result':
        s.sawResponseEvent = true;
        s.sawResult = true;
        s.isError = ev.is_error === true;
        if (typeof ev.subtype === 'string') s.resultSubtype = ev.subtype;
        if (typeof ev.result === 'string') s.resultText = ev.result;
        if (typeof ev.num_turns === 'number') s.turns = ev.num_turns;
        if (typeof ev.total_cost_usd === 'number') s.costUsd = ev.total_cost_usd;
        if (ev.structured_output !== undefined) s.structuredOutput = ev.structured_output;
        if (isObject(ev.usage)) s.usage = readUsage(ev.usage);
        if (
          ev.is_error === true &&
          (ev.api_error_status === 429 || /rate_limit|usage_limit/i.test(String(ev.subtype ?? '')))
        ) {
          s.limitHint ??= typeof ev.result === 'string' ? ev.result : 'rate limit';
        }
        break;
      case 'rate_limit_event': {
        const info = isObject(ev.rate_limit_info) ? ev.rate_limit_info : ev;
        const status = typeof info.status === 'string' ? info.status : '';
        if (/^(rejected|exceeded|blocked|limit_reached)$/i.test(status)) {
          const at = info.resetsAt ?? info.resets_at;
          s.limitHint =
            typeof at === 'number' ? `usage limit reached|${String(at)}` : `rate limit ${status}`;
        }
        break;
      }
      default:
        break;
    }
  }
}
