import { beforeEach, describe, expect, it } from 'vitest';
import { MEETING_LIMITS } from '@devserver/shared';
import { FakeClock } from '../../src/adapters/host/clock.js';
import { SequentialIdGen } from '../../src/adapters/host/id-gen.js';
import { openDb, type DbHandle } from '../../src/db/client.js';
import { runMigrations } from '../../src/db/migrate.js';
import {
  MeetingRepoError,
  appendMeetingMessage,
  archiveMeetingRoom,
  createMeetingRoom,
  createMeetingSummary,
  createProject,
  createTicket,
  dismissActionItem,
  getActionItem,
  getMeetingRoom,
  getMeetingRoomByKey,
  linkActionItemToTicket,
  listActionItems,
  listMeetingMessages,
  listMeetingRooms,
  proposeActionItems,
  recordActionItemError,
  restoreActionItem,
  type RepoDeps,
} from '../../src/db/repos/index.js';

// DEV-30: 회의 repo 함수. 인메모리 DB에서 정상·없는 ID·중복 확정 방지를 확인한다.

let h: DbHandle;
let deps: RepoDeps;
let projectId: string;

beforeEach(async () => {
  h = openDb({ file: ':memory:' });
  await runMigrations(h);
  deps = { db: h.db, clock: new FakeClock(1000), ids: new SequentialIdGen() };
  projectId = createProject(deps, {
    slug: 'shop',
    ticketPrefix: 'SHOP',
    name: 'Shop',
    stack: 'node',
    folderPath: '/w/shop',
    status: 'active',
    createdVia: 'onboarding',
  }).id;
});

function code(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (e) {
    return e instanceof MeetingRepoError ? e.code : String(e);
  }
  return undefined;
}

function ticket(): string {
  return createTicket(deps, { projectId, type: 'enhancement', title: 't', origin: 'admin' }).id;
}

describe('회의방', () => {
  it('생성은 번호·키를 순서대로 할당하고 목록·키 조회가 된다', () => {
    const a = createMeetingRoom(deps, { projectId, title: '첫 회의', agenda: '안건' });
    const b = createMeetingRoom(deps, { projectId, title: '둘째' });
    expect([a.key, b.key]).toEqual(['SHOP-M1', 'SHOP-M2']);
    expect(a.agenda).toBe('안건');
    expect(getMeetingRoomByKey(deps, projectId, 'SHOP-M2')?.id).toBe(b.id);
    expect(getMeetingRoomByKey(deps, 'other', 'SHOP-M2')).toBeUndefined();
    expect(listMeetingRooms(deps, projectId).map((r) => r.key)).toEqual(['SHOP-M2', 'SHOP-M1']);
  });

  it('없는 프로젝트·없는 방', () => {
    expect(code(() => createMeetingRoom(deps, { projectId: 'x', title: 't' }))).toBe(
      'project_not_found',
    );
    expect(getMeetingRoom(deps, 'none')).toBeUndefined();
    expect(archiveMeetingRoom(deps, 'none')).toBeUndefined();
  });

  it('보관하면 목록 필터가 바뀌고 다시 보관해도 시각이 같으며 발언은 거부된다', () => {
    const r = createMeetingRoom(deps, { projectId, title: 't' });
    const closed = archiveMeetingRoom(deps, r.id)!;
    expect(closed.status).toBe('closed');
    expect(closed.closedAt).not.toBeNull();
    expect(archiveMeetingRoom(deps, r.id)!.closedAt).toBe(closed.closedAt);
    expect(listMeetingRooms(deps, projectId, { status: 'open' })).toHaveLength(0);
    expect(listMeetingRooms(deps, projectId, { status: 'closed' })).toHaveLength(1);
    expect(
      code(() => appendMeetingMessage(deps, { roomId: r.id, speaker: 'admin', body: 'x' })),
    ).toBe('room_closed');
  });

  it('열린 방 한도는 보관하면 다시 열린다', () => {
    const first = createMeetingRoom(deps, { projectId, title: '0' });
    for (let i = 1; i < MEETING_LIMITS.openRooms; i++)
      createMeetingRoom(deps, { projectId, title: `${i}` });
    expect(code(() => createMeetingRoom(deps, { projectId, title: 'over' }))).toBe(
      'open_room_limit',
    );
    archiveMeetingRoom(deps, first.id);
    expect(createMeetingRoom(deps, { projectId, title: 'ok' }).key).toBe('SHOP-M11');
  });
});

describe('발언', () => {
  it('seq가 1부터 이어지고 쪽 조회가 된다', () => {
    const r = createMeetingRoom(deps, { projectId, title: 't' });
    for (let i = 1; i <= 5; i++) {
      const m = appendMeetingMessage(deps, {
        roomId: r.id,
        speaker: 'admin',
        body: `m${i}`,
        mentions: ['dev'],
      });
      expect(m.seq).toBe(i);
    }
    expect(getMeetingRoom(deps, r.id)?.lastSeq).toBe(5);
    const p1 = listMeetingMessages(deps, r.id, { limit: 2 });
    expect(p1.items.map((m) => m.seq)).toEqual([1, 2]);
    expect(p1.nextAfterSeq).toBe(2);
    const p3 = listMeetingMessages(deps, r.id, { afterSeq: 4, limit: 2 });
    expect(p3.items.map((m) => m.seq)).toEqual([5]);
    expect(p3.nextAfterSeq).toBeNull();
    expect(listMeetingMessages(deps, 'none').items).toEqual([]);
  });

  it('없는 방은 거부된다', () => {
    expect(
      code(() => appendMeetingMessage(deps, { roomId: 'none', speaker: 'admin', body: 'x' })),
    ).toBe('room_not_found');
  });
});

describe('action item', () => {
  function setup() {
    const room = createMeetingRoom(deps, { projectId, title: 't' });
    const summary = createMeetingSummary(deps, {
      roomId: room.id,
      decisions: [],
      openIssues: [],
      coveredSeq: 0,
    });
    const items = proposeActionItems(deps, {
      summaryId: summary.id,
      items: [
        { title: 'A', suggestedType: 'issue' },
        { title: 'B', suggestedPriority: 'high' },
      ],
    });
    return { room, summary, items };
  }
  const approved = (title: string) => ({
    title,
    description: '',
    type: 'enhancement' as const,
    priority: 'medium' as const,
  });

  it('일괄 제안 저장은 item_no를 매기고 정리본 버전이 증가한다', () => {
    const { room, summary, items } = setup();
    expect(items.map((i) => [i.itemNo, i.state])).toEqual([
      [1, 'candidate'],
      [2, 'candidate'],
    ]);
    expect(items[1]!.suggestedPriority).toBe('high');
    expect(summary.version).toBe(1);
    expect(
      createMeetingSummary(deps, { roomId: room.id, decisions: [], openIssues: [], coveredSeq: 0 })
        .version,
    ).toBe(2);
    expect(listActionItems(deps, room.id, { state: 'candidate' })).toHaveLength(2);
    expect(code(() => proposeActionItems(deps, { summaryId: 'none', items: [] }))).toBe(
      'summary_not_found',
    );
  });

  it('확정은 티켓 연결을 기록하고 재확정·기각은 거부된다', () => {
    const { items } = setup();
    const t = ticket();
    const r = linkActionItemToTicket(deps, {
      itemId: items[0]!.id,
      ticketId: t,
      approved: approved('A'),
    });
    expect(r.ok && r.item.state).toBe('linked');
    expect(r.ok && r.item.ticketId).toBe(t);
    expect(
      linkActionItemToTicket(deps, {
        itemId: items[0]!.id,
        ticketId: ticket(),
        approved: approved('A'),
      }),
    ).toEqual({ ok: false, reason: 'already_linked' });
    expect(getActionItem(deps, items[0]!.id)?.ticketId).toBe(t);
    expect(dismissActionItem(deps, items[0]!.id)).toEqual({ ok: false, reason: 'already_linked' });
    expect(restoreActionItem(deps, items[0]!.id)).toEqual({ ok: false, reason: 'already_linked' });
  });

  it('같은 티켓을 다른 항목에 연결하면 DB 유일 제약이 막는다', () => {
    const { items } = setup();
    const t = ticket();
    linkActionItemToTicket(deps, { itemId: items[0]!.id, ticketId: t, approved: approved('A') });
    expect(() =>
      linkActionItemToTicket(deps, { itemId: items[1]!.id, ticketId: t, approved: approved('B') }),
    ).toThrow();
    expect(getActionItem(deps, items[1]!.id)?.state).toBe('candidate');
  });

  it('기각·복원·기각 항목 확정 불가', () => {
    const { items } = setup();
    const d = dismissActionItem(deps, items[1]!.id);
    expect(d.ok && d.item.state).toBe('dismissed');
    expect(dismissActionItem(deps, items[1]!.id).ok).toBe(true);
    expect(
      linkActionItemToTicket(deps, {
        itemId: items[1]!.id,
        ticketId: ticket(),
        approved: approved('B'),
      }),
    ).toEqual({ ok: false, reason: 'not_candidate' });
    const r = restoreActionItem(deps, items[1]!.id);
    expect(r.ok && r.item.state).toBe('candidate');
    expect(r.ok && r.item.dismissedAt).toBeNull();
  });

  it('없는 항목 ID', () => {
    expect(dismissActionItem(deps, 'none')).toEqual({ ok: false, reason: 'not_found' });
    expect(restoreActionItem(deps, 'none')).toEqual({ ok: false, reason: 'not_found' });
    expect(
      linkActionItemToTicket(deps, { itemId: 'none', ticketId: 't', approved: approved('x') }),
    ).toEqual({ ok: false, reason: 'not_found' });
    expect(getActionItem(deps, 'none')).toBeUndefined();
    expect(recordActionItemError(deps, 'none', 'e')).toBeUndefined();
  });

  it('실패 사유 기록 후 확정하면 사유가 지워진다', () => {
    const { items } = setup();
    expect(recordActionItemError(deps, items[0]!.id, '실패')?.lastError).toBe('실패');
    const r = linkActionItemToTicket(deps, {
      itemId: items[0]!.id,
      ticketId: ticket(),
      approved: approved('A'),
    });
    expect(r.ok && r.item.lastError).toBeNull();
  });
});
