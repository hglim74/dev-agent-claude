// 05 5.1절 `applyState` 전이표(T-APL-01~12). 티켓 `status`는 `done`을 유지한 채 이 필드만 바뀐다.
import type { ApplyState, Origin, Resolution, TicketStatus, TicketType } from '@devserver/shared';
import type { Actor } from '../events.js';

export type ApplyEvent =
  | {
      type: 'evaluate_start';
      ticket: {
        type: TicketType;
        origin: Origin;
        status: TicketStatus;
        resolution: Resolution | null;
      };
    }
  | { type: 'auto_pass' }
  | { type: 'need_approval' }
  | { type: 'approve'; reauthenticated: boolean; targetMatches: boolean }
  | { type: 'reject'; note: string }
  | { type: 'auto_apply_disabled' }
  | { type: 'start' }
  | { type: 'prepare_failed' }
  | { type: 'applied' }
  | { type: 'apply_failed' }
  | { type: 'rolled_back' }
  | { type: 'included'; by: 'newer_apply' | 'manual_update' };

export type ApplyResult =
  | { ok: true; ruleId: string; actor: Actor; from: ApplyState | null; next: ApplyState }
  | { ok: false; code: 'not_allowed' | 'guard'; guard?: string; message: string };

const REOPENABLE: readonly ApplyState[] = ['approval_waiting', 'rejected', 'failed', 'rolled_back'];

export function transitionApply(current: ApplyState | null, event: ApplyEvent): ApplyResult {
  const go = (ruleId: string, actor: Actor, next: ApplyState): ApplyResult => ({
    ok: true,
    ruleId,
    actor,
    from: current,
    next,
  });
  const no = (): ApplyResult => ({
    ok: false,
    code: 'not_allowed',
    message: `허용되지 않는 applyState 전이: ${current ?? '없음'}에서 ${event.type}`,
  });

  switch (event.type) {
    case 'evaluate_start': {
      const t = event.ticket;
      if (current !== null) return no();
      // `no_change`·`canceled`는 applyState를 만들지 않는다. 자가 장애 티켓(issue+system)만 대상.
      if (
        t.type !== 'issue' ||
        t.origin !== 'system' ||
        t.status !== 'done' ||
        t.resolution !== 'completed'
      ) {
        return {
          ok: false,
          code: 'guard',
          guard: 'not_self_heal_completed',
          message: '완료된 자가 장애 티켓만 평가한다',
        };
      }
      return go('T-APL-01', 'system', 'evaluating');
    }
    case 'auto_pass':
      return current === 'evaluating' ? go('T-APL-02', 'system', 'queued') : no();
    case 'need_approval':
      return current === 'evaluating' ? go('T-APL-03', 'system', 'approval_waiting') : no();
    case 'approve':
      if (current !== 'approval_waiting') return no();
      if (!event.reauthenticated)
        return { ok: false, code: 'guard', guard: 'reauth_required', message: '재인증이 필요하다' };
      if (!event.targetMatches) {
        return {
          ok: false,
          code: 'guard',
          guard: 'approval_target_changed',
          message: '요청의 C·M이 현재와 다르다',
        };
      }
      return go('T-APL-04', 'human', 'queued');
    case 'reject':
      return current === 'approval_waiting' ? go('T-APL-05', 'human', 'rejected') : no();
    case 'auto_apply_disabled':
      return current === 'queued' ? go('T-APL-06', 'system', 'approval_waiting') : no();
    case 'start':
      return current === 'queued' ? go('T-APL-07', 'system', 'applying') : no();
    case 'prepare_failed':
      return current === 'queued' ? go('T-APL-08', 'system', 'failed') : no();
    case 'applied':
      return current === 'applying' ? go('T-APL-09', 'system', 'applied') : no();
    case 'apply_failed':
      return current === 'applying' ? go('T-APL-10', 'system', 'failed') : no();
    case 'rolled_back':
      return current === 'applying' ? go('T-APL-11', 'system', 'rolled_back') : no();
    case 'included':
      return current && REOPENABLE.includes(current)
        ? go('T-APL-12', 'system', event.by === 'newer_apply' ? 'superseded' : 'applied')
        : no();
  }
}
