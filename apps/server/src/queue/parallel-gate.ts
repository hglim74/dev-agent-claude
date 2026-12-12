import {
  getSetting,
  getTicket,
  listDependencies,
  listSubtasks,
  type JobRow,
  type RepoDeps,
  type TicketRow,
} from '../db/repos/index.js';
import {
  evaluateSubtaskStart,
  parseChangeFiles,
  type DepTicket,
  type SubtaskBlock,
} from './dependency.js';

// 19 3.2·3.3절: 하위 티켓 착수 조건을 DB 상태로 판정해 스케줄러 훅으로 잇는다.
// 요청 티켓 사이(3.3절)는 `dependsOn`만 본다(스케줄러의 `dependency`). 파일이 겹쳐도 막지 않는다.

const DEFAULT_MAX_STEPS = 30;

function toDep(t: TicketRow): DepTicket {
  return {
    id: t.id,
    key: t.key,
    status: t.status,
    waitingFor: t.waitingFor,
    planOrder: t.planOrder,
    requestChanged: t.requestChangedAt !== null,
    stepsSinceConfirm: t.stepsSinceConfirm,
    changeFiles: parseChangeFiles(t.changeFilesJson),
  };
}

export class ParallelGate {
  constructor(private readonly repo: RepoDeps) {}

  /** `maxSteps.impl`(프로젝트 → 전역 → 기본 30) */
  maxSteps(projectId: string): number {
    const v =
      getSetting<number>(this.repo, { scope: 'project', projectId }, 'maxSteps.impl') ??
      getSetting<number>(this.repo, { scope: 'global' }, 'maxSteps.impl');
    return typeof v === 'number' && v >= 1 ? v : DEFAULT_MAX_STEPS;
  }

  /** 하위 티켓의 작업이 지금 시작할 수 있는가. 막혔으면 이유 */
  subtaskBlock(ticket: TicketRow): SubtaskBlock | null {
    if (ticket.type !== 'subtask' || !ticket.parentId) return null;
    const parent = getTicket(this.repo, ticket.parentId);
    if (!parent) return { reason: 'parent_busy', detail: '상위 티켓 작업 중' };
    const siblings = listSubtasks(this.repo, parent.id)
      .filter((s) => s.id !== ticket.id)
      .map(toDep);
    return evaluateSubtaskStart({
      ticket: toDep(ticket),
      parent: toDep(parent),
      siblings,
      dependencies: listDependencies(this.repo, ticket.id).map((d) => ({
        key: d.key,
        status: d.status,
      })),
      maxSteps: this.maxSteps(ticket.projectId),
    });
  }

  /** 대기 사유 표시용 문구(19 10절). 막히지 않았으면 null */
  describe(job: JobRow): string | null {
    const t = getTicket(this.repo, job.ticketId);
    return t ? (this.subtaskBlock(t)?.detail ?? null) : null;
  }
}
