import { guideMaterials, GUIDE_INSTALL_DOC, GUIDE_USAGE_DOC } from './new-dev-flow.js';
import type { RepoDeps, TicketRow } from '../db/repos/index.js';

// 05 6절·08 7.2절: 추가 개발(`enhancement`)의 가이드 작성(`documenting`) 단계 보조 함수.
// 흐름 자체는 `transitions/enhancement.ts`(T-ENH-*)와 `SpecFlow`·`IssueFlow`가 맡고, 신규 개발과 다른 점만 둔다:
// 설치·실행·화면·사용법에 변화가 없으면 가이드를 고치지 않고 "갱신 불필요" 사유를 구조화 결과로 돌려줄 수 있다(T-ENH-15).

/** 추가 개발 가이드 작업의 입력 자료. 신규 개발의 자료에서 "항상 작성" 지시를 "필요할 때만 갱신"으로 바꾼다. */
export function enhancementGuideMaterials(repo: RepoDeps, ticket: TicketRow): string {
  const base = guideMaterials(repo, ticket);
  const cut = base.lastIndexOf('\n\n');
  const head = cut >= 0 ? base.slice(0, cut) : base;
  return [
    head,
    `이번 변경이 설치·설정·화면·사용법에 영향을 주면 ${GUIDE_INSTALL_DOC}·${GUIDE_USAGE_DOC}를 승인된 spec/ 문서와 실제 구현에 맞게 고친다.`,
    '영향이 없으면 파일을 고치지 말고 data.guideUpdate를 "not_needed"로, data.reason에 사유(설치·설정·화면·사용법에 변화 없음)를 적어 돌려준다.',
  ].join('\n\n');
}
