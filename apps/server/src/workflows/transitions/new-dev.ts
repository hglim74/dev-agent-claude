// 05 4절 신규 개발(T-NEW-01~14).
import { handleDevFlow, type DevFlowSpec } from './dev-flow.js';
import type { Handler } from './util.js';

export const NEW_DEV_SPEC: DevFlowSpec = {
  analysis: false,
  documenting: true,
  mandatoryApproval: true,
  specChangeSince: null,
  guideAllowsNotNeeded: false,
  ids: {
    assign: 'T-NEW-01',
    specWritten: 'T-NEW-02',
    reviewApproval: 'T-NEW-03',
    specApprove: 'T-NEW-04',
    specReject: 'T-NEW-05',
    planReady: 'T-NEW-06',
    childrenDone: 'T-NEW-07',
    replan: 'T-NEW-08',
    specChanged: 'T-NEW-09',
    rewrite: 'T-NEW-10',
    guideDone: 'T-NEW-11',
    mergeFix: 'T-NEW-12',
    mergeDone: 'T-NEW-13',
    approveReturn: 'T-NEW-14',
  },
};

export const handleNewDev: Handler = (s, e, c) => handleDevFlow(NEW_DEV_SPEC, s, e, c);
