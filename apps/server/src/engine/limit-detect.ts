// 08 8.1절(INH-19): 사용량 한도 감지.
// 1순위는 구조화된 표시(`StreamSummary.limitHint`), 2순위는 run이 오류로 끝났을 때 stderr·오류 결과 본문에만 정규식을 적용한다.
// AI의 일반 응답과 도구 출력에는 적용하지 않는다 — 정상 본문에 "rate limit" 문구가 있어도 한도가 아니다.

export const LIMIT_PATTERN =
  /usage limit reached|limit will reset at|hit your limit|resets\s+(at\s+)?\d{1,2}(:\d{2})?\s*(am|pm)|rate_limit_error|exceed your account's rate limit|Error:\s*429|too many requests|5-hour limit|weekly limit/i;

export const SOURCE_TEXT_MAX = 500;

export interface LimitProbe {
  /** 스트림 파서가 읽은 구조화 한도 표시 */
  structuredHint?: string | null;
  /** 종료 코드 ≠ 0, 오류 결과, 결과 없음 중 하나라도 해당하는가 */
  endedInError: boolean;
  stderr: string;
  /** 오류 결과 이벤트의 본문(`is_error`인 `result`) */
  errorResultText?: string | null;
  /** 비밀값 마스킹(SEC-32). 없으면 그대로 */
  mask?: (s: string) => string;
}

export interface LimitDetection {
  reached: boolean;
  source: 'structured' | 'text' | null;
  /** 일치한 줄(500자 이내, 가림). 해제 시각 계산은 `timeText`로 한다 */
  sourceText: string | null;
  /** 해제 시각 계산(8.2절)에 넣을 원문 */
  timeText: string;
}

const NONE: LimitDetection = { reached: false, source: null, sourceText: null, timeText: '' };

function clip(line: string, mask?: (s: string) => string): string {
  const m = mask ? mask(line.trim()) : line.trim();
  return m.length > SOURCE_TEXT_MAX ? m.slice(0, SOURCE_TEXT_MAX) : m;
}

export function detectLimit(p: LimitProbe): LimitDetection {
  const hint = p.structuredHint?.trim();
  if (hint) {
    return { reached: true, source: 'structured', sourceText: clip(hint, p.mask), timeText: hint };
  }
  if (!p.endedInError) return NONE;
  const text = [p.errorResultText ?? '', p.stderr].filter((t) => t !== '').join('\n');
  const lines = text.split(/\r?\n/);
  const hit = lines.find((l) => LIMIT_PATTERN.test(l));
  if (hit === undefined) return NONE;
  return { reached: true, source: 'text', sourceText: clip(hit, p.mask), timeText: text };
}
