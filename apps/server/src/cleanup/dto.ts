import type { CleanupItemRow, CleanupRunRow } from '../db/repos/index.js';
import { describeRule } from './scan.js';

// 12 11.5절 `CleanupRun`·`CleanupItem`

export function toRunDto(r: CleanupRunRow) {
  return {
    id: r.id,
    triggerKind: r.triggerKind,
    autoDelete: r.autoDelete === 1,
    startFreeGb: r.startFreeGb,
    endFreeGb: r.endFreeGb,
    targetGb: r.targetGb,
    freedBytes: r.freedBytes,
    result: r.result,
    scannedAt: r.scannedAt,
    scanPartial: r.scanPartial === 1,
    startedAt: r.startedAt,
    endedAt: r.endedAt,
  };
}

export function toItemDto(i: CleanupItemRow) {
  const { removable, impact } = describeRule(i.rule);
  const isAllow = /^A[1-8]$/.test(i.rule);
  return {
    id: i.id,
    runId: i.runId,
    rule: i.rule,
    path: i.path,
    projectId: i.projectId,
    sizeBytes: i.sizeBytes,
    modifiedAt: i.modifiedAt,
    inode: i.inode,
    state: i.state,
    reason: i.reason,
    approvedBy: i.approvedBy,
    approvedAt: i.approvedAt,
    createdAt: i.createdAt,
    updatedAt: i.updatedAt,
    removable: isAllow ? true : removable,
    impact: isAllow ? '' : impact,
  };
}
