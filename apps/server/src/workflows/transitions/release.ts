// 05 7절 릴리즈(T-REL-01~12). 릴리즈는 계획·하위 티켓을 만들지 않고 AI가 코드를 고치지 않는다.
import { effect } from '../events.js';
import { at, guardFailed, notAllowed, ok, type Handler } from './util.js';

export const handleRelease: Handler = (state, event, ctx) => {
  switch (event.type) {
    case 'assign':
      if (!at(state, ['open'])) return notAllowed(state, event);
      if (!ctx.dependenciesDone)
        return guardFailed('dependencies_not_done', '선행 티켓이 모두 완료되지 않았다');
      return ok(state, 'T-REL-01', 'system', { status: 'versioning' });
    case 'version_committed':
      if (!at(state, ['versioning'])) return notAllowed(state, event);
      return ok(state, 'T-REL-02', 'system', { status: 'building' });
    case 'build_done':
      if (!at(state, ['building'])) return notAllowed(state, event);
      return ok(state, 'T-REL-03', 'system', { status: 'testing' });
    case 'test_passed':
      if (!at(state, ['testing'])) return notAllowed(state, event);
      return ok(
        state,
        'T-REL-04',
        'system',
        { status: 'release_approval', waitingFor: 'approval' },
        [
          effect('create_approval', {
            approvalKind: 'release',
            testCommandEmpty: !!ctx.testCommandEmpty,
          }),
          effect('notify', { event: 'approval_request' }),
        ],
      );
    case 'restart': {
      // "실패" 상태의 building·testing·merging(머지 반영 전)과 반려·대상 불일치로 멈춘 versioning에서 다시 시작.
      const failedStage =
        at(state, ['building', 'testing'], 'action', 'failed') ||
        (at(state, ['merging'], 'action', 'failed') && !ctx.mergeApplied);
      const rework = at(state, ['versioning'], 'action', 'release_rework');
      if (!failedStage && !rework) return notAllowed(state, event);
      return ok(state, 'T-REL-05', 'human', { status: 'versioning', waitingFor: 'none' }, [
        effect('reset_retry_count'),
        effect('enqueue'),
      ]);
    }
    case 'release_approve':
      if (!at(state, ['release_approval'], 'approval')) return notAllowed(state, event);
      if (!ctx.approvalTargetMatches) {
        // 대상 버전·commit·산출물이 달라졌다: 요청을 만료하고 처음부터 다시(시스템 전이).
        return ok(
          state,
          'T-REL-06',
          'system',
          { status: 'versioning', waitingFor: 'action', holdReason: 'release_rework' },
          [
            effect('expire_approval'),
            effect('comment', { commentKind: 'system', code: 'release_target_changed' }),
            effect('notify', { event: 'action_required' }),
          ],
        );
      }
      return ok(state, 'T-REL-06', 'human', { status: 'merging', waitingFor: 'none' });
    case 'release_reject':
      if (!at(state, ['release_approval'], 'approval')) return notAllowed(state, event);
      return ok(
        state,
        'T-REL-07',
        'human',
        { status: 'versioning', waitingFor: 'action', holdReason: 'release_rework' },
        [
          effect('mark_rejected'),
          effect('comment', { commentKind: 'system', code: 'release_rejected' }),
        ],
      );
    case 'merge_done': {
      if (!at(state, ['merging'])) return notAllowed(state, event);
      // 9.1절: merging·deploying 진입 시 승인 기록을 다시 확인한다.
      if (!ctx.releaseApprovalValid)
        return guardFailed('approval_missing', '배포 승인 기록이 없다(APR-2)');
      if ((ctx.deployTarget ?? 'none') === 'none') {
        return ok(
          state,
          'T-REL-09',
          'system',
          { status: 'done', waitingFor: 'none', resolution: 'completed' },
          [effect('notify', { event: 'ticket_done' })],
        );
      }
      return ok(state, 'T-REL-08', 'system', { status: 'deploying' });
    }
    case 'manual_step_required':
      if (!at(state, ['deploying'])) return notAllowed(state, event);
      return ok(
        state,
        'T-REL-10',
        'system',
        { status: 'manual_step', waitingFor: 'action', holdReason: 'manual_step' },
        [
          effect('comment', { commentKind: 'system', code: 'manual_step' }),
          effect('notify', { event: 'action_required' }),
        ],
      );
    case 'manual_step_complete':
      if (!at(state, ['manual_step'], 'action', 'manual_step')) return notAllowed(state, event);
      return ok(state, 'T-REL-11', 'human', { status: 'deploying', waitingFor: 'none' }, [
        effect('enqueue'),
      ]);
    case 'deploy_verified':
      if (!at(state, ['deploying'])) return notAllowed(state, event);
      if (!ctx.releaseApprovalValid)
        return guardFailed('approval_missing', '배포 승인 기록이 없다(APR-2)');
      return ok(
        state,
        'T-REL-12',
        'system',
        { status: 'done', waitingFor: 'none', resolution: 'completed' },
        [effect('notify', { event: 'ticket_done' })],
      );
    default:
      return null;
  }
};
