// @vitest-environment jsdom
import '../test/dom';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import type { MeetingActionItem, MeetingMessage, MeetingRoom } from '../api/types';
import { errorBody } from '../test/fake-api';
import { renderApp } from '../test/render';

const PROJECTS = {
  'GET /projects': () => ({
    body: { items: [{ id: 'p1', slug: 'shop', name: 'shop-app', status: 'active' }] },
  }),
};

const room = (over: Partial<MeetingRoom> = {}): MeetingRoom => ({
  id: 'r1',
  projectId: 'p1',
  key: 'SHOP-M1',
  title: '로그인 개선',
  agenda: '',
  status: 'open',
  draining: false,
  lastSeq: 4,
  createdAt: '2026-12-24T00:00:00Z',
  updatedAt: '2026-12-24T00:00:00Z',
  ...over,
});

const msg = (seq: number, speaker: MeetingMessage['speaker'], body: string): MeetingMessage => ({
  id: `m${seq}`,
  roomId: 'r1',
  seq,
  speaker,
  status: 'done',
  body,
  mentions: [],
  triggerMessageId: null,
  attemptNo: 1,
  stopReason: null,
  waitReason: null,
  truncated: false,
  contextTrimmed: false,
  createdAt: '2026-12-24T00:00:00Z',
});

const item = (over: Partial<MeetingActionItem> = {}): MeetingActionItem => ({
  id: 'i1',
  roomId: 'r1',
  summaryId: 's1',
  title: '잠금 해제 API 추가',
  description: '',
  suggestedType: 'enhancement',
  suggestedPriority: 'medium',
  state: 'candidate',
  ticketId: null,
  ticketKey: null,
  lastError: null,
  ...over,
});

describe('미팅룸 목록 (S-29)', () => {
  it('방 목록과 빈 상태, 권한 없음을 보여 준다', async () => {
    renderApp('/p/shop/meetings', {
      ...PROJECTS,
      'GET /projects/shop/meetings': () => ({
        body: {
          items: [room()],
          limits: { openRooms: { count: 1, max: 10 }, totalRooms: { count: 1, max: 100 } },
        },
      }),
    });
    expect(await screen.findByRole('link', { name: /SHOP-M1/ })).toHaveAttribute(
      'href',
      '/p/shop/meetings/SHOP-M1',
    );
  });

  it('방이 없으면 안내 문구를 보인다', async () => {
    renderApp('/p/shop/meetings', {
      ...PROJECTS,
      'GET /projects/shop/meetings': () => ({
        body: {
          items: [],
          limits: { openRooms: { count: 0, max: 10 }, totalRooms: { count: 0, max: 100 } },
        },
      }),
    });
    expect(await screen.findByText(/미팅룸이 없습니다/)).toBeInTheDocument();
  });

  it('403이면 권한 없음 문구를 보인다', async () => {
    renderApp('/p/shop/meetings', {
      ...PROJECTS,
      'GET /projects/shop/meetings': () => ({
        status: 403,
        body: errorBody('forbidden', '권한 없음'),
      }),
    });
    expect(await screen.findByText('이 회의를 볼 권한이 없습니다.')).toBeInTheDocument();
  });
});

describe('미팅룸 (S-30)', () => {
  const base = {
    ...PROJECTS,
    'GET /projects/shop/meetings/SHOP-M1': () => ({ body: room() }),
    'GET /projects/shop/meetings/SHOP-M1/summaries/latest': () => ({
      status: 404,
      body: errorBody('not_found', '없음'),
    }),
  };

  it('역할별로 구분해 보여 주고 발언을 전송한다', async () => {
    const user = userEvent.setup();
    const { calls } = renderApp('/p/shop/meetings/SHOP-M1', {
      ...base,
      'GET /projects/shop/meetings/SHOP-M1/messages': () => ({
        body: {
          items: [
            msg(1, 'admin', '로그인 잠금 정책 논의'),
            msg(2, 'planner', '기획 의견'),
            msg(3, 'dev', '개발 의견'),
            { ...msg(4, 'qa', ''), status: 'streaming' },
          ],
          nextCursor: null,
        },
      }),
      'POST /projects/shop/meetings/SHOP-M1/messages': () => ({
        status: 201,
        body: { message: msg(5, 'admin', '다음'), replies: [], queued: true },
      }),
    });
    const thread = await screen.findByRole('list', { name: '대화' });
    expect(thread.querySelector('.meeting-role-planner')).toHaveTextContent('기획');
    expect(thread.querySelector('.meeting-role-dev')).toHaveTextContent('개발');
    expect(thread.querySelector('.meeting-role-qa')).toHaveTextContent('품질');
    expect(screen.getAllByText(/응답 중/).length).toBeGreaterThan(0);
    expect(await screen.findByText(/정리본이 없습니다/)).toBeInTheDocument();

    await user.type(screen.getByLabelText('발언 입력'), '다음 안건');
    await user.click(screen.getByRole('button', { name: '보내기' }));
    await waitFor(() =>
      expect(calls.some((c) => c.method === 'POST' && c.path.endsWith('/messages'))).toBe(true),
    );
    const post = calls.find((c) => c.method === 'POST' && c.path.endsWith('/messages'));
    expect(post?.body).toEqual({ body: '다음 안건' });
  });

  it('action item을 확정하면 생성된 티켓 링크를 보인다', async () => {
    const user = userEvent.setup();
    let confirmed = false;
    const { calls } = renderApp('/p/shop/meetings/SHOP-M1', {
      ...base,
      'GET /projects/shop/meetings/SHOP-M1/messages': () => ({
        body: { items: [msg(1, 'admin', '안건')], nextCursor: null },
      }),
      'GET /projects/shop/meetings/SHOP-M1/summaries/latest': () => ({
        body: {
          id: 's1',
          roomId: 'r1',
          version: 1,
          coveredSeq: 4,
          stale: false,
          decisions: [{ text: '잠금 정책 변경' }],
          openIssues: [],
          actionItems: [
            confirmed ? item({ state: 'linked', ticketId: 't9', ticketKey: 'SHOP-9' }) : item(),
          ],
          createdAt: '2026-12-24T00:00:00Z',
        },
      }),
      'POST /projects/shop/meetings/SHOP-M1/items/approve': () => {
        confirmed = true;
        return {
          body: {
            results: [
              {
                itemId: 'i1',
                result: 'created',
                item: item({ state: 'linked', ticketId: 't9', ticketKey: 'SHOP-9' }),
                ticket: { id: 't9', key: 'SHOP-9' },
                errors: [],
                duplicateOf: null,
                error: null,
              },
            ],
            createdCount: 1,
            skippedCount: 0,
            failedCount: 0,
          },
        };
      },
    });
    await user.click(await screen.findByRole('button', { name: /티켓 만들기/ }));
    const link = await screen.findByRole('link', { name: 'SHOP-9 열기' });
    expect(link).toHaveAttribute('href', '/t/SHOP-9');
    const approve = calls.find((c) => c.path.endsWith('/items/approve'));
    expect(approve?.body).toEqual({ items: [{ itemId: 'i1' }] });
  });
});
