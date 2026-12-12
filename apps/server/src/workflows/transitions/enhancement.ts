// 05 6절 추가 개발(T-ENH-01~18).
import { handleDevFlow, type DevFlowSpec } from './dev-flow.js';
import type { Handler } from './util.js';

export const ENHANCEMENT_SPEC: DevFlowSpec = {
  analysis: true,
  documenting: true,
  mandatoryApproval: false,
  specChangeSince: null,
  guideAllowsNotNeeded: true,
  ids: {
    assign: 'T-ENH-01',
    analysisChange: 'T-ENH-02',
    analysisNoChange: 'T-ENH-03',
    noChangeComplete: 'T-ENH-04',
    specWritten: 'T-ENH-05',
    reviewApproval: 'T-ENH-06',
    reviewSkip: 'T-ENH-07',
    specApprove: 'T-ENH-08',
    specReject: 'T-ENH-09',
    planReady: 'T-ENH-10',
    replan: 'T-ENH-11',
    specChanged: 'T-ENH-12',
    rewrite: 'T-ENH-13',
    childrenDone: 'T-ENH-14',
    guideDone: 'T-ENH-15',
    mergeFix: 'T-ENH-16',
    mergeDone: 'T-ENH-17',
    approveReturn: 'T-ENH-18',
  },
};

export const handleEnhancement: Handler = (s, e, c) => handleDevFlow(ENHANCEMENT_SPEC, s, e, c);
