// 05 8.1절 하위 티켓(T-SUB-01~03). 질문·실패·한도·자원 정지는 공통 전이가 하위 티켓의 waitingFor에 기록한다.
import { effect } from '../events.js';
import { cancelTicket } from './common.js';
import { at, guardFailed, notAllowed, ok, type Handler } from './util.js';

export const handleSubtask: Handler = (state, event, ctx) => {
  switch (event.type) {
    case 'assign':
      if (!at(state, ['open'])) return notAllowed(state, event);
      if (!ctx.subtaskStartable)
        return guardFailed('not_startable', '착수 조건(19 3.2절)을 만족하지 않는다');
      return ok(state, 'T-SUB-01', 'system', { status: 'implementing' });
    case 'subtask_done':
      if (!at(state, ['implementing'])) return notAllowed(state, event);
      if (!event.verifyPassed || !event.mergedToParent) {
        return guardFailed(
          'not_merged',
          'run 성공·verifyCommand 통과·메인 브랜치 반영(commit, 호환 하위는 머지)이 모두 필요하다',
        );
      }
      return ok(
        state,
        'T-SUB-02',
        'system',
        { status: 'done', waitingFor: 'none', resolution: 'completed' },
        [effect('notify', { event: 'stage_progress' })],
      );
    case 'cancel':
      // T-SUB-03: open·implementing에서만(하위 티켓의 상태는 이 둘과 종료 상태뿐이다).
      return cancelTicket(state, event, ctx, 'T-SUB-03');
    default:
      return null;
  }
};
