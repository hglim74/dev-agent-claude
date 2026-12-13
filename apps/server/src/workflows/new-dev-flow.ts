import fs from 'node:fs';
import path from 'node:path';
import { listComments, listSubtasks, type RepoDeps, type TicketRow } from '../db/repos/index.js';

// 05 4절·08 7.2절: 신규 개발(`new_dev`)의 마지막 단계 — 가이드 작성(`guide`) 작업의 순수 보조 함수.
// 흐름 자체(spec 생성 → 승인 → 구현 계획 → 구현 → 가이드 → 머지)는 전이표(`transitions/new-dev.ts`)와
// `SpecFlow`(spec)·`IssueFlow`(계획·구현·가이드·머지)가 나눠 맡고, 여기서는 가이드 단계의 입력 자료와 성공 판정 사실만 만든다.

/** 신규 개발이 반드시 만들어야 하는 가이드 문서(08 7.2절·15 문서). */
export const GUIDE_INSTALL_DOC = 'docs/install.md';
export const GUIDE_USAGE_DOC = 'docs/usage.md';

function nonEmptyFile(cwd: string, rel: string): boolean {
  try {
    return fs.readFileSync(path.join(cwd, rel), 'utf8').trim().length > 0;
  } catch {
    return false;
  }
}

/** 작업 폴더에 설치·사용 가이드가 본문과 함께 있는가(`checkKindSpecific`의 `guide` 사실). */
export function guideDocFacts(cwd: string): {
  installDocNonEmpty: boolean;
  usageDocNonEmpty: boolean;
} {
  return {
    installDocNonEmpty: nonEmptyFile(cwd, GUIDE_INSTALL_DOC),
    usageDocNonEmpty: nonEmptyFile(cwd, GUIDE_USAGE_DOC),
  };
}

/** 가이드 작성 AI에게 줄 입력 자료: 요청 내용·구현 요약(하위 티켓)·관리자 코멘트. */
export function guideMaterials(repo: RepoDeps, ticket: TicketRow): string {
  const parts: string[] = [
    `작업 유형: guide`,
    `티켓: ${ticket.key} (${ticket.type}) ${ticket.title}`,
  ];
  if (ticket.description.trim()) parts.push(`요청 내용:\n${ticket.description}`);
  const kids = listSubtasks(repo, ticket.id).filter((k) => k.status !== 'canceled');
  if (kids.length > 0) {
    parts.push(`구현한 하위 작업:\n${kids.map((k) => `- ${k.key} ${k.title}`).join('\n')}`);
  }
  const notes = listComments(repo, ticket.id).filter(
    (c) => c.author === 'admin' && c.kind === 'note',
  );
  if (notes.length > 0) {
    parts.push(`관리자 코멘트:\n${notes.map((c) => `- ${c.body}`).join('\n')}`);
  }
  parts.push(
    `${GUIDE_INSTALL_DOC}(설치·실행 방법)와 ${GUIDE_USAGE_DOC}(사용 방법)를 승인된 spec/ 문서와 실제 구현 코드에 맞게 작성한다. 두 파일 모두 본문이 있어야 한다.`,
  );
  return parts.join('\n\n');
}
