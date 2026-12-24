import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import {
  createMeetingSummary,
  createUser,
  getActionItem,
  getTicket,
  listMeetingMessages,
  proposeActionItems,
} from '../../src/db/repos/index.js';
import type { RepoDeps } from '../../src/db/repos/index.js';
import { tickets } from '../../src/db/schema/index.js';
import { EventBus } from '../../src/events/bus.js';
import type { AiAdapter } from '../../src/adapters/ai/claude-adapter.js';
import type { ModuleLogger } from '../../src/logging/index.js';
import { MeetingService } from '../../src/workflows/meeting-service.js';
import { TicketService } from '../../src/workflows/ticket-service.js';
import { makeKit } from '../harness/queue-kit.js';

// DEV-33: action item 확정 → 기존 TicketService로 티켓 생성·연결 [FR-MTG-5·FR-MTG-6]

const log: ModuleLogger = {
  fatal: () => undefined,
  error: () => undefined,
  warn: () => undefined,
  info: () => undefined,
  debug: () => undefined,
};

function countTickets(s: { kit: { repo: RepoDeps }; p: { id: string } }): number {
  return s.kit.repo.db
    .select({ id: tickets.id })
    .from(tickets)
    .where(eq(tickets.projectId, s.p.id))
    .all().length;
}

async function setup() {
  const kit = await makeKit();
  const bus = new EventBus({ now: () => kit.clock.now() });
  const tickets = new TicketService({
    repo: kit.repo,
    bus,
    dataRoot: '/tmp/unused-meeting-confirm',
  });
  const service = new MeetingService({
    repo: kit.repo,
    bus,
    ai: {} as AiAdapter,
    clock: kit.clock,
    log,
    logsRoot: '/tmp/unused-meeting-confirm-logs',
    tickets,
    autoStart: false,
  });
  const p = kit.project();
  const uid = createUser(kit.repo, { username: 'admin', passwordHash: 'x' }).id;
  const room = service.createRoom(p.id, { title: '결제', agenda: '의제' }, uid);
  const summary = createMeetingSummary(kit.repo, {
    roomId: room.id,
    decisions: [{ text: '결제 먼저', evidence: [1] }],
    openIssues: [{ text: '환불 정책', roles: ['qa'], evidence: [2] }],
    coveredSeq: 0,
  });
  const items = proposeActionItems(kit.repo, {
    summaryId: summary.id,
    items: [
      {
        title: '결제 오류 수정',
        description: '결제 실패 처리',
        suggestedType: 'issue',
        evidence: ['1'],
      },
      { title: '환불 화면', description: '환불', suggestedType: null },
    ],
  });
  return { kit, service, tickets, p, uid, room, items };
}

describe('MeetingService.confirmActionItem [FR-MTG-5]', () => {
  it('확정하면 origin=admin 티켓이 생기고 항목에 티켓 ID가 기록되며 출처가 DTO에 나온다', async () => {
    const s = await setup();
    const res = s.service.confirmActionItem(s.items[0]!.id, { kind: 'admin', userId: s.uid });
    const t = getTicket(s.kit.repo, res.ticketId)!;
    expect(t.origin).toBe('admin');
    expect(t.type).toBe('issue');
    expect(t.createdBy).toBe(s.uid);
    expect(t.description).toContain('결제 실패 처리');
    expect(t.description).toContain('관련 결정사항');
    expect(t.description).toContain(`미팅 ${s.room.key} · v1 · 항목 1`);
    const item = getActionItem(s.kit.repo, s.items[0]!.id)!;
    expect(item).toMatchObject({ state: 'linked', ticketId: t.id, linkedBy: s.uid });
    expect(JSON.parse(item.approvedJson!)).toMatchObject({
      title: '결제 오류 수정',
      type: 'issue',
    });
    const detail = s.tickets.detail(t.key);
    expect(detail.meeting).toEqual({
      meetingId: s.room.id,
      meetingKey: s.room.key,
      summaryVersion: 1,
      itemNo: 1,
      itemId: item.id,
    });
    const msgs = listMeetingMessages(s.kit.repo, s.room.id, { limit: 50 }).items;
    expect(msgs.some((m) => m.speaker === 'system' && m.body === `${t.key} 생성`)).toBe(true);
  });

  it('편집값과 유형 기본값(enhancement)을 쓰고, 직접 만든 티켓에는 출처가 없다', async () => {
    const s = await setup();
    const res = s.service.confirmActionItem(
      s.items[1]!.id,
      { kind: 'admin', userId: s.uid },
      { title: '환불 화면 개선', priority: 'high' },
    );
    const t = getTicket(s.kit.repo, res.ticketId)!;
    expect(t).toMatchObject({ type: 'enhancement', title: '환불 화면 개선', priority: 'high' });
    const plain = s.tickets.create(
      s.p.id,
      {
        type: 'enhancement',
        title: '직접',
        description: '',
        priority: 'medium',
        labels: [],
        dependsOn: [],
        relates: [],
        stopAfterPlan: false,
        alwaysApproveSpec: false,
      },
      s.uid,
    );
    expect(plain.meeting).toBeNull();
  });

  it('재확정은 already_linked로 거절되고 티켓이 더 생기지 않는다', async () => {
    const s = await setup();
    s.service.confirmActionItem(s.items[0]!.id, { kind: 'admin', userId: s.uid });
    expect(() =>
      s.service.confirmActionItem(s.items[0]!.id, { kind: 'admin', userId: s.uid }),
    ).toThrowError(expect.objectContaining({ code: 'already_linked' }));
    expect(countTickets(s)).toBe(1);
  });

  it('일반 사용자·AI·시스템 경로는 forbidden이고 티켓이 생기지 않는다', async () => {
    const s = await setup();
    for (const kind of ['user', 'ai', 'system'] as const) {
      expect(() =>
        s.service.confirmActionItem(s.items[0]!.id, { kind, userId: s.uid }),
      ).toThrowError(expect.objectContaining({ code: 'forbidden' }));
    }
    expect(() =>
      s.service.confirmActionItem(s.items[0]!.id, { kind: 'admin', userId: null }),
    ).toThrowError(expect.objectContaining({ code: 'forbidden' }));
    expect(getActionItem(s.kit.repo, s.items[0]!.id)!.state).toBe('candidate');
    expect(countTickets(s)).toBe(0);
  });

  it('항목 값 검증 실패·제외된 항목은 거절한다', async () => {
    const s = await setup();
    expect(() =>
      s.service.confirmActionItem(
        s.items[0]!.id,
        { kind: 'admin', userId: s.uid },
        { type: 'release' },
      ),
    ).toThrowError(expect.objectContaining({ code: 'validation_failed' }));
    expect(() =>
      s.service.confirmActionItem(s.items[0]!.id, { kind: 'admin', userId: s.uid }, { title: ' ' }),
    ).toThrowError(expect.objectContaining({ code: 'validation_failed' }));
    expect(() =>
      s.service.confirmActionItem('없는id', { kind: 'admin', userId: s.uid }),
    ).toThrowError(expect.objectContaining({ code: 'not_found' }));
  });

  it('티켓 생성이 실패하면 항목은 candidate로 남고 사유가 기록되며 고아 티켓이 없다', async () => {
    const s = await setup();
    // 프로젝트를 보관 상태로 바꿔 생성을 실패시킨다
    const { updateProjectStatus } = await import('../../src/db/repos/index.js');
    updateProjectStatus(s.kit.repo, s.p.id, 'archived');
    expect(() =>
      s.service.confirmActionItem(s.items[0]!.id, { kind: 'admin', userId: s.uid }),
    ).toThrow();
    const item = getActionItem(s.kit.repo, s.items[0]!.id)!;
    expect(item.state).toBe('candidate');
    expect(item.ticketId).toBeNull();
    expect(item.lastError).toBeTruthy();
  });
});
