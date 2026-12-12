// 05 2절: 상태 머신의 입력(현재 상태·맥락)과 출력(전이 결과).

import type {
  HoldReason,
  Milestone,
  Resolution,
  TicketStatus,
  TicketType,
  WaitingFor,
} from '@devserver/shared';
import type { Actor, Effect } from './events.js';

export interface TicketState {
  type: TicketType;
  status: TicketStatus;
  waitingFor: WaitingFor;
  /** `waitingFor=action`일 때만 값이 있다(05 2.1절). */
  holdReason: HoldReason | null;
  /** 종료 상태에서만 값이 있다(05 2.2절). */
  resolution: Resolution | null;
}

/**
 * 전이 조건 판정에 쓰는 사실. 값 수집은 호출자가 한다(DB·Git·큐 조회).
 * 빠진 값은 "조건 불충족"으로 본다(안전한 쪽).
 */
export interface WorkflowContext {
  /** 서버가 지원하는 마일스톤. 기본은 `CURRENT_MILESTONE`. */
  milestone?: Milestone;
  /** T-NEW-01: 선행 티켓이 모두 `done`이고 작업이 배정됨. */
  dependenciesDone?: boolean;
  /** 질문·승인 요청이 미해결로 남아 있는가(10.3절 재개 후 복원). */
  pendingQuestion?: boolean;
  /** 질문 보류의 답변이 저장되었는가(3.2절 `question_paused`의 "재개" 활성 조건). */
  answerSaved?: boolean;
  /** 상위·하위 모두 실행 중 run이 없는가(T-NEW-08, 9.4절). */
  noActiveRuns?: boolean;
  /** 하위 티켓이 `waitingFor=action`인가(T-NEW-08). */
  childActionWaiting?: boolean;
  /** 승인 요청의 대상(commit 해시·버전·산출물 SHA-256)이 현재와 같은가. */
  approvalTargetMatches?: boolean;
  /** T-NEW-09로 온 승인 요청이 돌아갈 상태(T-NEW-14). 없으면 일반 spec 승인. */
  approvalReturnStatus?: 'implementing' | 'documenting' | null;
  /** 9.1절: `new_dev`의 유효한 spec 승인 기록이 있는가. */
  specApprovalValid?: boolean;
  /** 9.1절: `release`의 배포 승인 기록이 있는가. */
  releaseApprovalValid?: boolean;
  /** 8.3절 상위 완료 조건 입력. */
  children?: { nonCanceled: number; allDone: boolean; hasActiveJobs: boolean };
  /** 8.3절 3항: 미해결 승인 요청이 있는가. */
  hasPendingApproval?: boolean;
  /** 10.2절: 기본 브랜치에 머지가 이미 반영되었는가. */
  mergeApplied?: boolean;
  /** T-NEW-12: 지금까지 자동 추가한 수정 하위 티켓 수와 상한. */
  autoFixCount?: number;
  maxRetries?: number;
  /** T-REL-08/09: `deploy.target`. */
  deployTarget?: 'none' | 'google_play';
  /** 10.2절: `deploying`에서 업로드가 실행 중인가 / 원격 조회로 미반영이 확인되었는가. */
  uploadRunning?: boolean;
  remoteNotReflected?: boolean;
  /** T-REL-04: `testCommand`가 비어 있으면 승인 요청에 경고를 표시한다. */
  testCommandEmpty?: boolean;
  /** T-SUB-01: 19 3.2절 착수 조건을 모두 만족하는가. */
  subtaskStartable?: boolean;
}

export type RejectCode =
  /** 종료 상태(`done`·`canceled`)는 나가는 전이가 없다. */
  | 'terminal'
  /** 05의 전이표에 없는 (유형, 상태, 대기, 사건) 조합. */
  | 'not_allowed'
  /** 전이표에는 있으나 전이 조건을 만족하지 않는다. `guard`에 이유 코드. */
  | 'guard'
  /** 생성할 수 없는 유형·출처(마일스톤 미지원 포함). */
  | 'unsupported';

export interface TransitionOk {
  ok: true;
  /** `T-NEW-04` 같은 05의 전이 ID. 표에 ID가 없는 보조 전이는 `W-`로 시작한다. */
  ruleId: string;
  actor: Actor;
  from: TicketState;
  next: TicketState;
  statusChanged: boolean;
  effects: Effect[];
}

export interface TransitionRejected {
  ok: false;
  code: RejectCode;
  /** `guard`일 때 조건 이름. */
  guard?: string;
  message: string;
}

export type TransitionResult = TransitionOk | TransitionRejected;
