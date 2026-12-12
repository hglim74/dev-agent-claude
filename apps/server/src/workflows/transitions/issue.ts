// 05 5절 이슈 처리(T-ISS-01~17). 5.1절 자가 장애 티켓도 같은 전이표를 쓴다(상태 값을 늘리지 않는다).
import { handleDevFlow, type DevFlowSpec } from './dev-flow.js';
import type { Handler } from './util.js';

export const ISSUE_SPEC: DevFlowSpec = {
  analysis: true,
  documenting: false,
  mandatoryApproval: false,
  // 17 8절·05 Step 12: issue의 spec 변경 흐름은 M3(Step 47)에서 지원한다. 그 전에는 안내 후 사람에게 넘긴다.
  specChangeSince: 'M3',
  guideAllowsNotNeeded: false,
  ids: {
    assign: 'T-ISS-01',
    analysisChange: 'T-ISS-02',
    analysisNoChange: 'T-ISS-03',
    noChangeComplete: 'T-ISS-04',
    specWritten: 'T-ISS-05',
    reviewApproval: 'T-ISS-06',
    reviewSkip: 'T-ISS-07',
    specApprove: 'T-ISS-08',
    specReject: 'T-ISS-09',
    planReady: 'T-ISS-10',
    replan: 'T-ISS-11',
    specChanged: 'T-ISS-12',
    rewrite: 'T-ISS-13',
    childrenDone: 'T-ISS-14',
    mergeFix: 'T-ISS-15',
    mergeDone: 'T-ISS-16',
    approveReturn: 'T-ISS-17',
  },
};

export const handleIssue: Handler = (s, e, c) => handleDevFlow(ISSUE_SPEC, s, e, c);
