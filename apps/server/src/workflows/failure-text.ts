// 작업 실패 요약을 코멘트 본문으로 줄인다. 요약은 "원인 한 줄 + 명령 출력 끝부분" 꼴이라
// 앞에서 자르면 실패한 시험·오류(출력의 끝)가 잘려 나간다. 첫 줄은 남기고 나머지는 끝부분을 남긴다.

/** 코멘트 본문의 최대 글자 수(로그를 담는 다른 실패 코멘트의 12,000자보다 짧게) */
export const FAILURE_COMMENT_MAX = 4_000;
const HEAD_MAX = 500;
const OMITTED = '…(앞부분 생략)\n';

// eslint-disable-next-line no-control-regex -- 터미널 색 코드 제거
const ANSI_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;

export function stripAnsi(s: string): string {
  return s.replace(ANSI_RE, '');
}

/** `실패 원인: …` 코멘트 본문용 요약(색 코드 제거, 첫 줄 + 끝부분) */
export function clipFailureSummary(summary: string, max = FAILURE_COMMENT_MAX): string {
  const s = stripAnsi(summary);
  if (s.length <= max) return s;
  const nl = s.indexOf('\n');
  const head = (nl < 0 ? s : s.slice(0, nl)).slice(0, HEAD_MAX);
  const budget = max - head.length - 1 - OMITTED.length;
  if (nl < 0 || budget <= 0) return s.slice(0, max);
  return `${head}\n${OMITTED}${s.slice(s.length - budget)}`;
}
