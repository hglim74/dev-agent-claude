import type { GitCli } from '../../adapters/git/git-cli.js';
import { specImpactFlags } from '../../engine/output-contract.js';

// 05 9.2절(FR-WF-8): `issue`·`enhancement`의 spec 변경에 대한 조건부 승인 판정.
// 서버가 판정하는 APC-1·2·3·6·7(git diff·run 기록·티켓 옵션)과 AI가 판정하는 APC-4·5(`specImpact`)를 합친다.
// 이 파일의 `judgeSpecApproval`은 순수 함수이고, git에서 사실을 모으는 일은 `collectSpecDiffFacts`가 한다.

export const APC_LINE_LIMIT = 30;

export type ApcId = 'APC-1' | 'APC-2' | 'APC-3' | 'APC-4' | 'APC-5' | 'APC-6' | 'APC-7';

export const APC_LABELS: Record<ApcId, string> = {
  'APC-1': 'spec 문서 파일의 추가·삭제·이름 변경',
  'APC-2': `추가·삭제 줄 수 합계가 ${String(APC_LINE_LIMIT)}줄 초과`,
  'APC-3': '요구사항 ID의 추가·삭제',
  'APC-4': '사용자에게 보이는 동작·수용 기준의 변경',
  'APC-5': '데이터·외부 API·인증·개인정보·결제·외부 연동의 변경',
  'APC-6': 'onConflict=auto로 AI가 스스로 정한 내용이 spec에 반영됨',
  'APC-7': '티켓의 "spec 변경 시 항상 승인" 옵션',
};

/** 승인 판정에서 제외하는 파일(06 8.3절). `.md`가 아닌 파일은 spec 문서가 아니다. */
export function isApprovalSpecPath(p: string): boolean {
  return p.startsWith('spec/') && p.endsWith('.md') && p !== 'spec/README.md';
}

/** 요구사항 ID(`FR-WF-4`, `NFR-SEC-1` 등). 문서 안에서 줄 단위로 찾는다. */
const REQ_ID_RE = /\b(?:FR|NFR)-[A-Z][A-Z0-9]*(?:-[A-Z0-9]+)*\b/g;

export type SpecFileChange = 'added' | 'deleted' | 'renamed' | 'modified';

export interface SpecDiffFacts {
  /** 판정 대상(README 제외) 문서의 변경 목록 */
  files: { path: string; change: SpecFileChange; oldPath?: string }[];
  /** 추가 + 삭제 줄 수 */
  changedLines: number;
  /** 새로 생긴 요구사항 ID(추가된 줄에만 있고 삭제된 줄에는 없는 것) */
  addedReqIds: string[];
  /** 사라진 요구사항 ID */
  removedReqIds: string[];
}

export interface SpecApprovalJudgeInput {
  facts: SpecDiffFacts;
  /** APC-4·5: 마지막 승인 이후 spec을 바꾼 run들의 `specImpact`. 비어 있으면 AI 판정 없음 → 해당으로 본다 */
  impacts: readonly unknown[];
  /** APC-6: onConflict=auto로 AI가 스스로 정한 내용이 spec에 반영됨 */
  autoDecided: boolean;
  /** APC-7: 티켓의 "spec 변경 시 항상 승인" */
  alwaysApprove: boolean;
}

export interface SpecApprovalJudgement {
  required: boolean;
  /** 해당한 기준 ID(번호순). 승인이 필요 없으면 빈 배열 */
  criteria: ApcId[];
  /** `spec/`이 바뀌지 않았거나(판정 대상 문서 없음) 판정 대상 변경이 없을 때 true */
  noSpecChange: boolean;
}

function idsOf(text: string): Set<string> {
  return new Set(text.match(REQ_ID_RE) ?? []);
}

/** diff 본문(`-U0`)에서 추가·삭제 줄 수와 요구사항 ID 증감을 센다. */
export function summarizeDiffText(diffText: string): {
  changedLines: number;
  addedReqIds: string[];
  removedReqIds: string[];
} {
  let changedLines = 0;
  const added: string[] = [];
  const removed: string[] = [];
  for (const line of diffText.split('\n')) {
    if (line.startsWith('+++') || line.startsWith('---')) continue;
    if (line.startsWith('+')) {
      changedLines += 1;
      added.push(line.slice(1));
    } else if (line.startsWith('-')) {
      changedLines += 1;
      removed.push(line.slice(1));
    }
  }
  const a = idsOf(added.join('\n'));
  const r = idsOf(removed.join('\n'));
  // 줄을 옮기거나 표현만 고친 것은 증감이 아니다: 양쪽에 모두 있는 ID는 뺀다.
  return {
    changedLines,
    addedReqIds: [...a].filter((x) => !r.has(x)).sort(),
    removedReqIds: [...r].filter((x) => !a.has(x)).sort(),
  };
}

/** 05 9.2절의 판정. 서버 판정이 해당이면 AI가 "불필요"라고 해도 요청한다. */
export function judgeSpecApproval(i: SpecApprovalJudgeInput): SpecApprovalJudgement {
  if (i.facts.files.length === 0) return { required: false, criteria: [], noSpecChange: true };
  const hit = new Set<ApcId>();
  if (i.facts.files.some((f) => f.change !== 'modified')) hit.add('APC-1');
  if (i.facts.changedLines > APC_LINE_LIMIT) hit.add('APC-2');
  if (i.facts.addedReqIds.length > 0 || i.facts.removedReqIds.length > 0) hit.add('APC-3');
  // AI 판정 결과가 없으면(빈 목록) 형식 오류와 같이 "해당"으로 본다.
  if (i.impacts.length === 0) {
    hit.add('APC-4');
    hit.add('APC-5');
  } else {
    const f = specImpactFlags(i.impacts);
    if (f.userBehaviorChanged) hit.add('APC-4');
    if (f.sensitiveChange) hit.add('APC-5');
  }
  if (i.autoDecided) hit.add('APC-6');
  if (i.alwaysApprove) hit.add('APC-7');
  const criteria = [...hit].sort();
  return { required: criteria.length > 0, criteria, noSpecChange: false };
}

/** 승인 요청·생략 코멘트에 넣는 "기준 ID + 설명" 문구 */
export function describeCriteria(ids: readonly ApcId[]): string {
  return ids.map((id) => `${id}(${APC_LABELS[id]})`).join(', ');
}

/** `git diff --name-status -M -z` 출력을 판정 대상 문서 변경 목록으로 바꾼다. */
export function parseNameStatus(out: string): SpecDiffFacts['files'] {
  const parts = out.split('\0').filter((s) => s !== '');
  const files: SpecDiffFacts['files'] = [];
  for (let i = 0; i < parts.length; ) {
    const status = parts[i] as string;
    const code = status[0];
    if (code === 'R' || code === 'C') {
      const oldPath = parts[i + 1];
      const newPath = parts[i + 2];
      i += 3;
      if (oldPath === undefined || newPath === undefined) break;
      // 판정 대상 문서 사이의 이동이거나 한쪽이라도 대상이면 이름 변경으로 본다.
      if (isApprovalSpecPath(oldPath) || isApprovalSpecPath(newPath)) {
        files.push({ path: newPath, change: 'renamed', oldPath });
      }
      continue;
    }
    const p = parts[i + 1];
    i += 2;
    if (p === undefined) break;
    if (!isApprovalSpecPath(p)) continue;
    files.push({
      path: p,
      change: code === 'A' ? 'added' : code === 'D' ? 'deleted' : 'modified',
    });
  }
  return files;
}

/**
 * `from..to`(점 두 개: 두 지점의 직접 비교)에서 바뀐 spec 문서의 사실을 모은다.
 * 티켓 브랜치와 기본 브랜치의 비교는 `from`에 merge-base를 넘긴다.
 */
export async function collectSpecDiffFacts(
  git: GitCli,
  cwd: string,
  from: string,
  to: string,
): Promise<SpecDiffFacts> {
  const ns = await git.run(
    cwd,
    ['diff', '--name-status', '-M', '-z', from, to, '--', 'spec/'],
    { allowFailure: true },
  );
  const files = parseNameStatus(ns.stdout);
  if (files.length === 0) return { files, changedLines: 0, addedReqIds: [], removedReqIds: [] };
  const paths = [...new Set(files.flatMap((f) => (f.oldPath ? [f.oldPath, f.path] : [f.path])))];
  const text = await git.run(
    cwd,
    ['diff', '-U0', '--no-color', '--no-ext-diff', '-M', from, to, '--', ...paths],
    { allowFailure: true },
  );
  return { files, ...summarizeDiffText(text.stdout) };
}

/** 티켓 브랜치가 기본 브랜치에서 갈라진 지점(merge-base). 없으면 null. */
export async function specMergeBase(
  git: GitCli,
  cwd: string,
  defaultBranch: string,
): Promise<string | null> {
  const r = await git.run(cwd, ['merge-base', defaultBranch, 'HEAD'], { allowFailure: true });
  return r.stdout.trim() || null;
}

/** onConflict=auto일 때 AI가 `decisions.md`에 새로 남긴 결정이 있는가(APC-6의 run 기록 근거) */
export async function decisionsAddedSince(
  git: GitCli,
  cwd: string,
  from: string,
  to = 'HEAD',
): Promise<boolean> {
  const r = await git.run(cwd, ['diff', '-U0', '--no-color', from, to, '--', 'decisions.md'], {
    allowFailure: true,
  });
  return r.stdout.split('\n').some((l) => l.startsWith('+') && !l.startsWith('+++'));
}
