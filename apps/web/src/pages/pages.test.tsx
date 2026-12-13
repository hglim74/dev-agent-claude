// @vitest-environment jsdom
import '../test/dom';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import type { Ticket, TicketComment, TicketSummary } from '../api/types';
import { errorBody } from '../test/fake-api';
import { renderApp } from '../test/render';
import { canCancelByDrag } from './KanbanPage';
import { shouldOpenStoredBoard } from './TicketListPage';
import { foldProgress, hasOpenQuestion, stagesOf } from './ticket-detail-model';
import { activeFilterCount, queryKeyOf, toApiQuery, toggleMulti } from './ticket-query';

const summary = (over: Partial<TicketSummary> = {}): TicketSummary => ({
  id: 't1',
  projectId: 'p1',
  number: 12,
  key: 'SHOP-12',
  type: 'issue',
  title: '로그인 잠금',
  status: 'implementing',
  waitingFor: 'none',
  holdReason: null,
  waitingSinceAt: null,
  priority: 'high',
  labels: ['auth'],
  parentId: null,
  planOrder: null,
  running: false,
  progress: { done: 3, total: 7 },
  origin: 'admin',
  persona: null,
  activePersona: null,
  grade: null,
  applyState: null,
  blockedBy: null,
  createdAt: 1,
  updatedAt: Date.now() - 180_000,
  completedAt: null,
  etag: '"1"',
  ...over,
});

const ticket = (over: Partial<Ticket> = {}): Ticket => ({
  ...summary(),
  description: '설명입니다',
  resolution: null,
  stopAfterPlan: false,
  alwaysApproveSpec: false,
  dependsOn: [],
  relates: [],
  childWaiting: false,
  attachments: [],
  openDecision: null,
  pendingApproval: null,
  queue: null,
  pause: null,
  changeFiles: null,
  incident: null,
  allowedActions: ['pause', 'cancel'],
  ...over,
});

const comment = (over: Partial<TicketComment> = {}): TicketComment => ({
  id: 'c1',
  ticketId: 't1',
  author: 'admin',
  kind: 'note',
  body: '코멘트',
  source: 'web',
  runId: null,
  persona: null,
  editedAt: null,
  deletedAt: null,
  createdAt: Date.now() - 60_000,
  attachments: [],
  decisionRequestId: null,
  etag: '"c"',
  ...over,
});

const PROJECTS = {
  'GET /projects': () => ({
    body: {
      items: [
        { id: 'p1', slug: 'shop', name: 'shop-app', status: 'active' },
        { id: 'p0', slug: 'devserver', name: '기본', status: 'active', isSystem: true },
      ],
    },
  }),
};

describe('티켓 질의·상세 규칙(순수 함수)', () => {
  it('필터는 항목별로 쌓이고 같은 키는 토글된다', () => {
    let p = new URLSearchParams('sort=priority');
    p = toggleMulti(p, 'type', 'issue');
    p = toggleMulti(p, 'type', 'new_dev');
    expect(p.getAll('type')).toEqual(['issue', 'new_dev']);
    p = toggleMulti(p, 'type', 'issue');
    expect(p.getAll('type')).toEqual(['new_dev']);
    expect(activeFilterCount(p)).toBe(1);
    const q = toApiQuery(p, { projectId: 'p1' });
    expect(q).toMatchObject({ type: ['new_dev'], sort: 'priority', projectId: 'p1' });
    expect(queryKeyOf(q)).toBe(queryKeyOf({ ...q }));
  });

  it('진행 코멘트가 3건 이상 이어질 때만 접는다', () => {
    const prog = (id: string) => comment({ id, author: 'system', kind: 'progress' });
    const two = foldProgress([prog('a'), prog('b'), comment({ id: 'n' })]);
    expect(two.map((e) => e.kind)).toEqual(['comment', 'comment', 'comment']);
    const three = foldProgress([prog('a'), prog('b'), prog('c'), comment({ id: 'n' })]);
    expect(three.map((e) => e.kind)).toEqual(['fold', 'comment']);
  });

  it('단계 표시줄은 유형별 순서에서 현재 위치를 가리킨다', () => {
    const s = stagesOf('new_dev', 'planning');
    expect(s.find((x) => x.status === 'spec_approval')?.state).toBe('done');
    expect(s.find((x) => x.status === 'planning')?.state).toBe('current');
    expect(s.find((x) => x.status === 'implementing')?.state).toBe('todo');
  });

  it('드래그 취소는 설정 티켓·종료 티켓을 제외하고, 저장된 칸반은 메뉴 진입에만 연다', () => {
    expect(canCancelByDrag({ type: 'issue', status: 'open' })).toBe(true);
    expect(canCancelByDrag({ type: 'setup', status: 'open' })).toBe(false);
    expect(canCancelByDrag({ type: 'issue', status: 'done' })).toBe(false);
    expect(shouldOpenStoredBoard('PUSH', 'k1', null, 'board')).toBe(true);
    expect(shouldOpenStoredBoard('POP', 'k1', null, 'board')).toBe(false);
    expect(shouldOpenStoredBoard('PUSH', 'k1', { keepView: true }, 'board')).toBe(false);
    expect(shouldOpenStoredBoard('PUSH', 'k1', null, 'list')).toBe(false);
    expect(hasOpenQuestion({ openDecision: { state: 'open' } })).toBe(true);
  });
});

describe('리스트 (S-05)', () => {
  it('행·배지·진행률을 보여 주고 질의 문자열을 API에 그대로 보낸다', async () => {
    const { calls } = renderApp('/tickets?type=issue&sort=priority', {
      ...PROJECTS,
      'GET /tickets': () => ({
        body: {
          items: [
            summary(),
            summary({
              id: 't2',
              key: 'SHOP-13',
              title: '실패 횟수 저장',
              type: 'subtask',
              waitingFor: 'answer',
              persona: 'impl_backend',
              progress: null,
            }),
          ],
          nextCursor: null,
          totalCount: 2,
        },
      }),
    });
    expect(await screen.findByRole('link', { name: 'SHOP-12' })).toHaveAttribute(
      'href',
      '/t/SHOP-12',
    );
    expect(screen.getByText('총 2건')).toBeInTheDocument();
    expect(screen.getByText('3/7')).toBeInTheDocument();
    expect(screen.getByText(/응답 대기\(답변\)/)).toBeInTheDocument();
    const call = calls.find((c) => c.path === '/tickets')!;
    expect(call.search).toContain('type=issue');
    expect(call.search).toContain('sort=priority');
    expect(call.search).toContain('limit=50');
  });

  it('조건에 맞는 항목이 없으면 필터 초기화를 보여 준다', async () => {
    renderApp('/tickets?type=issue', {
      ...PROJECTS,
      'GET /tickets': () => ({ body: { items: [], nextCursor: null, totalCount: 0 } }),
    });
    expect(await screen.findByText('조건에 맞는 항목이 없습니다.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '필터 초기화' })).toBeInTheDocument();
  });

  it('티켓이 없으면 만들기 버튼, "더 보기"는 커서로 다음 50건을 부른다', async () => {
    const user = userEvent.setup();
    let page = 0;
    const { calls } = renderApp('/p/shop/tickets', {
      ...PROJECTS,
      'GET /tickets': () => {
        page += 1;
        return page === 1
          ? { body: { items: [summary()], nextCursor: 'cur1', totalCount: 2 } }
          : {
              body: {
                items: [summary({ id: 't9', key: 'SHOP-9', title: '두번째' })],
                nextCursor: null,
              },
            };
      },
    });
    await screen.findByRole('link', { name: 'SHOP-12' });
    await user.click(screen.getByRole('button', { name: '더 보기' }));
    expect(await screen.findByRole('link', { name: 'SHOP-9' })).toBeInTheDocument();
    const reqs = calls.filter((c) => c.path === '/tickets');
    expect(reqs[0]!.search).toContain('projectId=p1');
    expect(reqs[1]!.search).toContain('cursor=cur1');
  });
});

describe('칸반 (S-04)', () => {
  const board = {
    'GET /tickets/board': () => ({
      body: {
        columns: [
          {
            column: 'open',
            statuses: ['open'],
            items: [summary({ status: 'open', key: 'SHOP-15' })],
          },
          {
            column: 'develop',
            statuses: ['implementing'],
            items: [summary(), summary({ id: 's', key: 'SHOP-1', type: 'setup', status: 'open' })],
          },
        ],
      },
    }),
  };

  it('7개 열을 그리고 setup 카드에는 메뉴가 없다', async () => {
    renderApp('/tickets/board', { ...PROJECTS, ...board });
    expect(await screen.findByRole('link', { name: 'SHOP-15' })).toBeInTheDocument();
    for (const name of ['접수', '분석·설계', '승인 대기', '개발·검증', '반영·배포', '완료', '취소'])
      expect(screen.getByRole('region', { name })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'SHOP-12 카드 메뉴' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'SHOP-1 카드 메뉴' })).not.toBeInTheDocument();
  });

  it('카드 메뉴의 티켓 취소는 영향 수치를 보여 주고 expected와 함께 취소한다', async () => {
    const user = userEvent.setup();
    const { calls } = renderApp('/tickets/board', {
      ...PROJECTS,
      ...board,
      'GET /tickets/SHOP-12/cancel-preview': () => ({
        body: {
          cancelable: true,
          blockReason: null,
          subtaskCount: 3,
          branches: ['a'],
          uncommittedCount: 2,
        },
      }),
      'POST /tickets/SHOP-12/actions/cancel': () => ({ body: ticket({ status: 'canceled' }) }),
    });
    await user.click(await screen.findByRole('button', { name: 'SHOP-12 카드 메뉴' }));
    await user.click(screen.getByRole('menuitem', { name: '티켓 취소' }));
    const dlg = await screen.findByRole('alertdialog');
    expect(
      within(dlg).getByText(/하위 티켓 3개, 남는 브랜치 1개, 미커밋 파일 2개/),
    ).toBeInTheDocument();
    expect(within(dlg).getByRole('button', { name: '닫기' })).toHaveFocus();
    await user.click(within(dlg).getByRole('button', { name: '티켓 취소' }));
    await waitFor(() => expect(calls.some((c) => c.path.endsWith('/actions/cancel'))).toBe(true));
    const post = calls.find((c) => c.path.endsWith('/actions/cancel'))!;
    expect(post.body).toEqual({
      expected: { status: 'implementing', waitingFor: 'none', holdReason: null },
    });
    expect(post.headers['Idempotency-Key']).toBeTruthy();
  });

  it('취소할 수 없으면 blockReason을 보여 준다', async () => {
    const user = userEvent.setup();
    renderApp('/tickets/board', {
      ...PROJECTS,
      ...board,
      'GET /tickets/SHOP-12/cancel-preview': () => ({
        body: {
          cancelable: false,
          blockReason: '머지가 끝나 취소할 수 없습니다',
          subtaskCount: 0,
          branches: [],
          uncommittedCount: 0,
        },
      }),
    });
    await user.click(await screen.findByRole('button', { name: 'SHOP-12 카드 메뉴' }));
    await user.click(screen.getByRole('menuitem', { name: '티켓 취소' }));
    expect(await screen.findByText('머지가 끝나 취소할 수 없습니다')).toBeInTheDocument();
  });
});

describe('티켓 생성 (S-06)', () => {
  it('지원하지 않는 유형은 비활성이고, 제목이 없으면 보내지 않는다', async () => {
    const user = userEvent.setup();
    const { calls } = renderApp('/p/shop/tickets/new', PROJECTS);
    expect(await screen.findByRole('radio', { name: /추가 개발/ })).toBeDisabled();
    expect(screen.getByRole('radio', { name: /신규 개발/ })).toBeEnabled();
    expect(screen.getByRole('radio', { name: /신규 개발/ })).toBeChecked();
    await user.click(screen.getByRole('button', { name: '티켓 만들기' }));
    expect(await screen.findByText(/제목을 입력해 주세요/)).toBeInTheDocument();
    expect(calls.some((c) => c.method === 'POST')).toBe(false);
  });

  it('만들면 상세로 이동하고, 기본 프로젝트에서는 릴리즈 링크를 숨긴다', async () => {
    const user = userEvent.setup();
    const { calls } = renderApp('/p/shop/tickets/new', {
      ...PROJECTS,
      'POST /projects/shop/tickets': () => ({ status: 201, body: ticket({ key: 'SHOP-15' }) }),
      'GET /tickets/SHOP-15': () => ({ body: ticket({ key: 'SHOP-15', title: '새 티켓' }) }),
      'GET /tickets/SHOP-15/comments': () => ({ body: { items: [], nextCursor: null } }),
    });
    expect(await screen.findByRole('link', { name: '릴리즈 만들기 →' })).toBeInTheDocument();
    await user.type(screen.getByLabelText(/^제목/), '새 티켓');
    await user.click(screen.getByRole('button', { name: '티켓 만들기' }));
    expect(await screen.findByText('설명입니다', {}, { timeout: 4000 })).toBeInTheDocument();
    const post = calls.find((c) => c.method === 'POST')!;
    expect(post.body).toMatchObject({ type: 'new_dev', title: '새 티켓', priority: 'medium' });
    expect(post.headers['Idempotency-Key']).toBeTruthy();
    expect(await screen.findByText('SHOP-15를 만들었습니다')).toBeInTheDocument();
  });

  it('서버 검증 오류는 입력란 아래에 보여 준다', async () => {
    const user = userEvent.setup();
    renderApp('/p/shop/tickets/new', {
      ...PROJECTS,
      'POST /projects/shop/tickets': () => ({
        status: 400,
        body: errorBody('validation_failed', '검증 실패', {
          details: [{ path: 'title', message: '너무 깁니다' }],
        }),
      }),
    });
    await user.type(await screen.findByLabelText(/^제목/), 'x');
    await user.click(screen.getByRole('button', { name: '티켓 만들기' }));
    expect(await screen.findByText(/너무 깁니다/)).toBeInTheDocument();
  });
});

describe('티켓 상세 (S-07)', () => {
  const base = (t: Ticket, comments: TicketComment[] = []) => ({
    ...PROJECTS,
    'GET /tickets/SHOP-12': () => ({ body: t }),
    'GET /tickets/SHOP-12/comments': () => ({ body: { items: comments, nextCursor: null } }),
  });

  it('allowedActions에 있는 버튼만 활성화하고 없는 것은 이유와 함께 비활성', async () => {
    renderApp(
      '/t/SHOP-12',
      base(
        ticket({
          waitingFor: 'action',
          holdReason: 'question_paused',
          allowedActions: ['cancel'],
          openDecision: null,
        }),
      ),
    );
    expect(await screen.findByText('질문 보류')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '재개' })).toBeDisabled();
    expect(screen.getByText('답변을 저장하면 재개할 수 있습니다')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '일시정지' })).not.toBeInTheDocument();
  });

  it('하위 티켓 역할은 관리자가 바꾸고 If-Match와 함께 PATCH한다(18 4.4절, ACC-AGT-2)', async () => {
    const user = userEvent.setup();
    const { calls } = renderApp('/t/SHOP-12', {
      ...base(
        ticket({ type: 'subtask', status: 'open', persona: 'devops' as never, etag: 'W/"1"' }),
      ),
      'PATCH /tickets/SHOP-12': () => ({ body: { ticket: {}, appliesFromNextRun: false } }),
    });
    const select = await screen.findByRole('combobox', { name: '담당 역할' });
    await user.selectOptions(select, 'impl_database');
    const patch = calls.find((c) => c.method === 'PATCH' && c.path === '/tickets/SHOP-12')!;
    expect(patch.body).toEqual({ persona: 'impl_database' });
    expect(patch.headers['If-Match']).toBe('W/"1"');
  });

  it('동작은 expected 상태와 Idempotency-Key를 보내고, 충돌이면 자동 재전송하지 않는다', async () => {
    const user = userEvent.setup();
    let hits = 0;
    const { calls } = renderApp('/t/SHOP-12', {
      ...base(
        ticket({ waitingFor: 'action', holdReason: 'failed', allowedActions: ['retry', 'cancel'] }),
      ),
      'POST /tickets/SHOP-12/actions/retry': () => {
        hits += 1;
        return { status: 409, body: errorBody('state_conflict', '상태가 바뀌었습니다') };
      },
    });
    await user.click(await screen.findByRole('button', { name: '재시도' }));
    expect(await screen.findByText('다른 곳에서 변경되었습니다')).toBeInTheDocument();
    const post = calls.find((c) => c.path.endsWith('/actions/retry'))!;
    expect(post.body).toEqual({
      expected: { status: 'implementing', waitingFor: 'action', holdReason: 'failed' },
    });
    expect(post.headers['Idempotency-Key']).toBeTruthy();
    expect(hits).toBe(1);
  });

  it('질문 선택지를 누르면 확인 시트를 거쳐 답변을 보낸다', async () => {
    const user = userEvent.setup();
    const decision = {
      id: 'd1',
      ticketId: 't1',
      questionCommentId: 'q1',
      answerCommentId: null,
      mode: 'ask' as const,
      stage: 's',
      summary: '충돌',
      options: [
        { no: 1, text: '오프라인 제외', recommended: true },
        { no: 2, text: '기기에도 저장', recommended: false },
      ],
      state: 'open' as const,
      selectedOption: null,
      answeredAt: null,
      createdAt: 1,
    };
    const { calls } = renderApp('/t/SHOP-12', {
      ...base(ticket({ waitingFor: 'answer', openDecision: decision }), [
        comment({
          id: 'q1',
          author: 'ai',
          kind: 'question',
          persona: 'impl_backend',
          body: '어느 쪽?',
          decisionRequestId: 'd1',
        }),
      ]),
      'POST /decisions/d1/answer': () => ({
        status: 201,
        body: { accepted: true, requiresResume: false },
      }),
    });
    expect(await screen.findByText('AI · 구현 BE')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '1. 오프라인 제외 (권장)' }));
    const dlg = await screen.findByRole('dialog');
    await user.click(within(dlg).getByRole('button', { name: '보내기' }));
    await waitFor(() => expect(calls.some((c) => c.path === '/decisions/d1/answer')).toBe(true));
    expect(calls.find((c) => c.path === '/decisions/d1/answer')!.body).toEqual({
      selectedOption: 1,
    });
    expect(screen.getByRole('button', { name: '답변으로 보내기' })).toBeInTheDocument();
  });

  it('질문이 없으면 "코멘트 남기기"이고 빈 내용은 보내지 않는다', async () => {
    const user = userEvent.setup();
    const { calls } = renderApp('/t/SHOP-12', {
      ...base(ticket()),
      'POST /tickets/SHOP-12/comments': () => ({ status: 201, body: comment() }),
    });
    await user.click(await screen.findByRole('button', { name: '코멘트 남기기' }));
    expect(await screen.findByText('내용을 입력해 주세요.')).toBeInTheDocument();
    await user.type(screen.getByLabelText('입력'), '확인했습니다');
    await user.click(screen.getByRole('button', { name: '코멘트 남기기' }));
    await waitFor(() =>
      expect(calls.some((c) => c.path === '/tickets/SHOP-12/comments' && c.method === 'POST')).toBe(
        true,
      ),
    );
    expect(calls.find((c) => c.method === 'POST')!.body).toEqual({ body: '확인했습니다' });
  });

  it('진행 코멘트 3건 이상은 접고, 자원 일시정지 안내를 보여 준다', async () => {
    renderApp(
      '/t/SHOP-12',
      base(
        ticket({
          waitingFor: 'resource',
          pause: {
            cause: 'memory',
            detail: { value: 1.2, threshold: 1.5 },
            stage: 'claude',
            pausedAt: Date.now() - 480_000,
          },
        }),
        [1, 2, 3].map((n) =>
          comment({ id: `p${n}`, author: 'system', kind: 'progress', createdAt: n }),
        ),
      ),
    );
    expect(await screen.findByRole('button', { name: '진행 기록 3건' })).toBeInTheDocument();
    expect(
      screen.getByText(/자원 일시정지 · 가용 메모리\(1.2GiB, 기준 1.5GiB\)/),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '재개' })).not.toBeInTheDocument();
  });

  it('없는 티켓은 404 안내', async () => {
    renderApp('/t/NOPE-1', PROJECTS);
    expect(await screen.findByText('삭제되었거나 없는 항목입니다.')).toBeInTheDocument();
  });
});
