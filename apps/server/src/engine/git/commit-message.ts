// 09 3.2절·06 7.1절: 서버가 만드는 commit 메시지. 제목은 `<type>(<scope>): <요약> [<티켓키>]` 72자 이내(넘으면 요약을 자름).

export const SUBJECT_MAX = 72;

export type CommitKind =
  | 'implement_feat'
  | 'implement_fix'
  | 'release_version'
  | 'merge_sub'
  | 'merge_parent_into_sub'
  | 'merge_default'
  | 'merge_default_into_ticket'
  | 'revert'
  | 'spec'
  | 'guide'
  | 'decisions';

export interface CommitMessageInput {
  kind: CommitKind;
  /** 요약(제목·한국어). 되돌리기·머지 외에는 필수 */
  summary?: string;
  /** 제목 `[<키>]`와 `Ticket` trailer에 쓸 티켓키. 없으면(external) 생략 */
  ticketKey?: string;
  runId?: string;
  specAction?: 'write' | 'cross-check' | 'optimize' | 'implement' | 'edit' | 'restore' | 'external';
  restoreFrom?: string;
  /** revert 전용: 되돌리는 머지 해시 */
  reverts?: string;
}

const codePoints = (s: string): string[] => Array.from(s);

function oneLine(s: string): string {
  return s.replace(/\s+/g, ' ').trim();
}

/** `prefix` + 요약 + suffix가 72자(코드 포인트) 이내가 되도록 요약만 자른다(말줄임표 `…` 1자). */
export function fitSubject(prefix: string, summary: string, suffix: string): string {
  const s = oneLine(summary);
  const budget = SUBJECT_MAX - codePoints(prefix).length - codePoints(suffix).length;
  if (codePoints(s).length <= budget) return `${prefix}${s}${suffix}`;
  const keep = Math.max(0, budget - 1);
  return `${prefix}${codePoints(s).slice(0, keep).join('').trimEnd()}…${suffix}`;
}

function head(kind: CommitKind): { prefix: string; withRun: boolean } {
  switch (kind) {
    case 'implement_feat':
      return { prefix: 'feat(app): ', withRun: true };
    case 'implement_fix':
      return { prefix: 'fix(app): ', withRun: true };
    case 'release_version':
      return { prefix: 'chore(release): ', withRun: false };
    case 'merge_sub':
    case 'merge_parent_into_sub':
    case 'merge_default':
    case 'merge_default_into_ticket':
      return { prefix: 'merge: ', withRun: false };
    case 'revert':
      return { prefix: 'revert: ', withRun: false };
    case 'spec':
      return { prefix: 'docs(spec): ', withRun: true };
    case 'guide':
      return { prefix: 'docs(guide): ', withRun: true };
    case 'decisions':
      return { prefix: 'docs(decisions): ', withRun: false };
  }
}

/** 고정 문구가 있는 종류의 요약 */
function fixedSummary(input: CommitMessageInput): string | undefined {
  switch (input.kind) {
    case 'merge_parent_into_sub':
      return '상위 브랜치 반영';
    case 'merge_default_into_ticket':
      return '<기본> 반영';
    default:
      return undefined;
  }
}

export function buildCommitMessage(input: CommitMessageInput): string {
  const { prefix, withRun } = head(input.kind);
  const summary = fixedSummary(input) ?? input.summary;
  if (!summary || oneLine(summary) === '') {
    throw new Error(`commit 요약이 필요합니다(kind=${input.kind})`);
  }
  const suffix = input.ticketKey ? ` [${input.ticketKey}]` : '';
  const subject = fitSubject(prefix, summary, suffix);
  const trailers: string[] = [];
  if (input.ticketKey) trailers.push(`Ticket: ${input.ticketKey}`);
  if (withRun && input.runId) trailers.push(`Run: ${input.runId}`);
  if (input.specAction) trailers.push(`Spec-Action: ${input.specAction}`);
  if (input.restoreFrom) trailers.push(`Restore-From: ${input.restoreFrom}`);
  if (input.kind === 'revert') {
    if (!input.reverts) throw new Error('revert commit에는 되돌리는 머지 해시가 필요합니다');
    trailers.push(`Reverts: ${input.reverts}`);
  }
  return trailers.length === 0 ? `${subject}\n` : `${subject}\n\n${trailers.join('\n')}\n`;
}

export function subjectOf(message: string): string {
  return message.split('\n', 1)[0] ?? '';
}
