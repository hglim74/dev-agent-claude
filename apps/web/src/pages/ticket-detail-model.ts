import type { TicketAction, TicketStatus, TicketType } from '@devserver/shared';
import type { TicketComment } from '../api/types';

// 13 5.7절 티켓 상세의 순수 규칙: 단계 표시, holdReason별 버튼, 진행 코멘트 접기.

/** 05 2.2절 유형별 상태 순서(진행 표시줄). */
export const STAGES: Record<string, TicketStatus[]> = {
  new_dev: [
    'open',
    'spec_writing',
    'spec_review',
    'spec_approval',
    'planning',
    'implementing',
    'documenting',
    'merging',
    'done',
  ],
  issue: [
    'open',
    'analyzing',
    'spec_writing',
    'spec_review',
    'spec_approval',
    'planning',
    'implementing',
    'merging',
    'done',
  ],
  enhancement: [
    'open',
    'analyzing',
    'spec_writing',
    'spec_review',
    'spec_approval',
    'planning',
    'implementing',
    'documenting',
    'merging',
    'done',
  ],
  release: [
    'open',
    'versioning',
    'building',
    'testing',
    'release_approval',
    'merging',
    'deploying',
    'manual_step',
    'done',
  ],
  subtask: ['open', 'implementing', 'done'],
  setup: ['open', 'done'],
};

export type StageState = 'done' | 'current' | 'todo';

export function stagesOf(
  type: TicketType,
  status: TicketStatus,
): { status: TicketStatus; state: StageState }[] {
  const list = STAGES[type] ?? STAGES.new_dev!;
  const idx = list.indexOf(status);
  // 취소·목록에 없는 상태는 현재 위치를 알 수 없으므로 모두 todo
  return list.map((s, i) => ({
    status: s,
    state:
      idx < 0 ? 'todo' : i < idx || status === 'done' ? 'done' : i === idx ? 'current' : 'todo',
  }));
}

export interface HoldButton {
  /** TicketAction이면 `allowedActions`로 활성화를 판단한다. 아니면 별도 데이터로 판단한다. */
  action?: TicketAction;
  special?: 'answer' | 'release_dependency' | 'manual_done';
}

/** 13 5.7절 표: `holdReason`별 안내와 버튼. 취소는 공통이라 여기에 없다. */
export const HOLD_BUTTONS: Record<string, HoldButton[]> = {
  paused: [{ action: 'resume' }],
  question_paused: [{ special: 'answer' }, { action: 'resume' }],
  failed: [{ action: 'retry' }],
  interrupted: [{ action: 'retry' }],
  limit_exhausted: [{ action: 'retry' }],
  step_limit: [{ action: 'continue' }],
  plan_confirm: [{ action: 'start_implementation' }, { action: 'replan' }],
  request_changed: [{ action: 'keep_spec' }, { action: 'rewrite_spec' }],
  dependency_canceled: [{ special: 'release_dependency' }],
  no_change_needed: [{ action: 'complete_no_change' }, { action: 'reanalyze' }],
  no_subtasks: [{ action: 'replan' }],
  release_rework: [{ action: 'restart_release' }],
  push_failed: [{ action: 'retry' }, { action: 'complete_without_push' }],
  manual_step: [{ special: 'manual_done' }],
};

export type TimelineEntry =
  | { kind: 'comment'; comment: TicketComment }
  | { kind: 'fold'; id: string; comments: TicketComment[] };

/** `system` 진행 코멘트가 3건 이상 이어지면 "진행 기록 N건"으로 접는다(시간순 입력). */
export function foldProgress(comments: TicketComment[]): TimelineEntry[] {
  const out: TimelineEntry[] = [];
  let run: TicketComment[] = [];
  const flush = (): void => {
    if (run.length >= 3) out.push({ kind: 'fold', id: `fold-${run[0]!.id}`, comments: run });
    else for (const c of run) out.push({ kind: 'comment', comment: c });
    run = [];
  };
  for (const c of comments) {
    if (c.author === 'system' && c.kind === 'progress') run.push(c);
    else {
      flush();
      out.push({ kind: 'comment', comment: c });
    }
  }
  flush();
  return out;
}

/** 관리자가 웹에서 쓴 `note`만 편집·삭제할 수 있다. */
export function isEditableComment(
  c: Pick<TicketComment, 'author' | 'kind' | 'source' | 'deletedAt'>,
): boolean {
  return c.author === 'admin' && c.kind === 'note' && c.source === 'web' && c.deletedAt === null;
}

/** 아직 답하지 않은 질문이 있어 기본 버튼이 "답변으로 보내기"인가. */
export function hasOpenQuestion(t: { openDecision: { state: string } | null }): boolean {
  return t.openDecision?.state === 'open';
}

export function resourceDetailText(pause: {
  detail: { value: number; threshold: number } | null;
  cause: string;
}): string {
  if (!pause.detail) return '';
  const unit = pause.cause === 'load' ? '' : pause.cause === 'disk' ? 'GB' : 'GiB';
  return `(${pause.detail.value}${unit}, 기준 ${pause.detail.threshold}${unit})`;
}
