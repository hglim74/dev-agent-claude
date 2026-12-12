// 05 8.2절 설정 티켓: 마법사 완료·취소로만 종료한다. 단계 진행·실패는 마법사 단계 상태가 관리한다.
import { effect } from '../events.js';
import { at, guardFailed, notAllowed, ok, type Handler } from './util.js';

export const handleSetup: Handler = (state, event) => {
  switch (event.type) {
    case 'wizard_complete':
      if (!at(state, ['open'])) return notAllowed(state, event);
      return ok(
        state,
        'W-SETUP-DONE',
        'system',
        { status: 'done', waitingFor: 'none', resolution: 'completed' },
        [effect('notify', { event: 'ticket_done' })],
      );
    case 'wizard_cancel':
      if (!at(state, ['open'])) return notAllowed(state, event);
      return ok(
        state,
        'W-SETUP-CANCEL',
        'human',
        { status: 'canceled', waitingFor: 'none', resolution: 'canceled' },
        [effect('stop_processes'), effect('remove_jobs')],
      );
    case 'cancel':
      return guardFailed(
        'setup_cancel_via_wizard',
        '설정 티켓은 마법사의 취소로만 취소한다(FR-PRJ-15)',
      );
    default:
      return null;
  }
};
