// @vitest-environment jsdom
import '../test/dom';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import type { DashboardData, InboxItem, RunRecord, TicketSummary } from '../api/types';
import { errorBody } from '../test/fake-api';
import { FakeEventSource, renderApp } from '../test/render';
import { queueReasonText } from './DashboardPage';
import { incidentLink } from './LogsPage';
import { waitedText } from './InboxPage';
import {
  MAX_ENTRIES,
  appendEntry,
  emptyBuffer,
  filterItems,
  parseEntryPayload,
} from './run-log-model';

const ticket = (over: Partial<TicketSummary> = {}): TicketSummary => ({
  id: 't1',
  projectId: 'p1',
  number: 13,
  key: 'SHOP-13',
  type: 'issue',
  title: '로그인 실패 횟수 저장',
  status: 'implementing',
  waitingFor: 'answer',
  holdReason: null,
  waitingSinceAt: Date.now() - 3 * 3600_000,
  priority: 'urgent',
  labels: [],
  parentId: null,
  planOrder: null,
  running: false,
  progress: null,
  origin: 'admin',
  persona: null,
  activePersona: null,
  grade: null,
  applyState: null,
  blockedBy: null,
  createdAt: 1,
  updatedAt: Date.now(),
  completedAt: null,
  etag: '"1"',
  ...over,
});

const dashboard = (over: Partial<DashboardData> = {}): DashboardData => ({
  waiting: { count: 2, longestSinceAt: Date.now() - 3 * 3600_000 },
  running: [
    { ticketKey: 'SHOP-13', runId: 'r1', persona: null, startedAt: Date.now() - 12 * 60_000 },
  ],
  slots: { ai: { running: 2, max: 2 }, build: { running: 0, max: 1 } },
  resourcePaused: [],
  resources: { availableGiB: 2.1, load: 0.62, diskFreeGb: 31, diskBlocked: false },
  cleanupCandidates: { count: 14, totalBytes: 23e9 },
  selfHeal: null,
  queued: 3,
  queuedByReason: { dependency: 2, slot: 1 },
  limit: null,
  byColumn: { open: 1, design: 2 },
  openByPriority: { urgent: 1, high: 0, medium: 2, low: 0 },
  throughput: { days7: 3, days30: 11 },
  avgLeadTimeMs: null,
  runSuccessRate7d: 0.92,
  failed: [ticket({ id: 't4', key: 'APP-4', title: '빌드 실패', waitingFor: 'action' })],
  costUsd30d: null,
  projects: [
    {
      id: 'p1',
      slug: 'shop',
      name: 'shop-app',
      status: 'active',
      openTicketCount: 5,
      waitingCount: 2,
      runningCount: 1,
      lastActivityAt: Date.now(),
    },
  ],
  recentComments: [],
  ...over,
});

describe('순수 함수', () => {
  it('대기열 사유별 수를 한 줄로 만든다', () => {
    expect(queueReasonText({ dependency: 2, slot: 1, none: 0 })).toBe(
      '선행 티켓·앞 단계 대기 2 · 실행 순서 대기 1',
    );
  });

  it('대기 시간을 분·시간으로 표기한다', () => {
    const now = 10 * 3600_000;
    expect(waitedText(now - 20 * 60_000, now)).toBe('20분');
    expect(waitedText(now - 3 * 3600_000, now)).toBe('3시간');
    expect(waitedText(null, now)).toBe('');
  });

  it('로그 버퍼는 2,000개를 넘으면 앞에서 지우고 표시한다', () => {
    let b = emptyBuffer();
    for (let i = 0; i < MAX_ENTRIES + 5; i++) {
      b = appendEntry(b, { at: i, kind: 'text', text: `t${i}`, toolName: null, truncated: false });
    }
    expect(b.items).toHaveLength(MAX_ENTRIES);
    expect(b.items[0]!.entry.text).toBe('t5');
    expect(b.trimmed).toBe(true);
  });

  it('필터는 종류별로 거른다', () => {
    let b = emptyBuffer();
    for (const kind of ['text', 'tool', 'tool_result', 'stderr'] as const) {
      b = appendEntry(b, { at: 1, kind, text: kind, toolName: null, truncated: false });
    }
    expect(filterItems(b.items, 'tool').map((i) => i.entry.kind)).toEqual(['tool', 'tool_result']);
    expect(filterItems(b.items, 'error').map((i) => i.entry.kind)).toEqual(['stderr']);
    expect(filterItems(b.items, 'all')).toHaveLength(4);
  });

  it('잘못된 log.entry 본문은 버린다', () => {
    expect(parseEntryPayload('not json')).toBeNull();
    expect(parseEntryPayload(JSON.stringify({ text: 1 }))).toBeNull();
  });

  it('장애 티켓 링크는 제목 80자·원인·ID를 채운다', () => {
    const to = incidentLink('shop', {
      ticketKey: 'SHOP-1',
      at: 0,
      runId: 'r9',
      exitCode: 1,
      summary: 'x'.repeat(200),
    });
    const q = new URL(to, 'http://x').searchParams;
    expect(to.startsWith('/p/shop/tickets/new?')).toBe(true);
    expect(q.get('type')).toBe('issue');
    expect(q.get('title')!.length).toBeLessThanOrEqual(80);
    expect(q.get('title')!.startsWith('[장애] ')).toBe(true);
    expect(q.get('description')).toContain('runId: r9');
    expect(q.get('description')).toContain('SHOP-1');
  });
});

describe('대시보드(S-02)', () => {
  it('지표 타일과 실행 중·실패 목록을 보여 주고 null은 —로 표시한다', async () => {
    renderApp('/', { 'GET /dashboard': () => ({ body: dashboard() }) });
    expect(await screen.findByRole('heading', { name: '대시보드 · 전체' })).toBeInTheDocument();
    const waiting = await screen.findByRole('link', { name: /내 대기/ });
    expect(waiting).toHaveAttribute('href', '/inbox');
    expect(within(waiting).getByText('2')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /^AI/ })).toHaveTextContent('2/2');
    expect(screen.getByRole('link', { name: /대기열/ })).toHaveTextContent(
      '선행 티켓·앞 단계 대기 2',
    );
    expect(screen.getByRole('link', { name: /^한도/ })).toHaveTextContent('—');
    expect(screen.getByRole('link', { name: /삭제 후보/ })).toHaveTextContent('14건 23GB');
    expect(screen.queryByRole('link', { name: /자가 장애/ })).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: '로그' })).toHaveAttribute('href', '/runs/r1');
    expect(screen.getByRole('link', { name: '열기' })).toHaveAttribute('href', '/t/APP-4');
    expect(screen.getByText(/성공률 92%/)).toBeInTheDocument();
  });

  it('프로젝트가 없으면 새로 만들기·가져오기만 보여 준다', async () => {
    renderApp('/', {
      'GET /projects': () => ({ body: { items: [] } }),
      'GET /dashboard': () => ({ body: dashboard({ projects: [] }) }),
    });
    expect(await screen.findByRole('link', { name: '새로 만들기' })).toHaveAttribute(
      'href',
      '/projects/new',
    );
    expect(screen.getByRole('link', { name: '가져오기' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /내 대기/ })).not.toBeInTheDocument();
  });

  it('프로젝트 범위는 projectId로 조회하고 폴더 점검 경고·원격 미연결을 보여 준다', async () => {
    const { calls } = renderApp('/p/shop', {
      'GET /dashboard': () => ({
        body: dashboard({ resources: null, cleanupCandidates: null, projects: null }),
      }),
      'GET /projects/shop': () => ({
        body: {
          id: 'p1',
          slug: 'shop',
          name: 'shop-app',
          status: 'active',
          remoteConnected: false,
          checkResult: { ok: false, warnings: ['폴더가 없습니다'] },
        },
      }),
    });
    expect(await screen.findByText('폴더가 없습니다')).toBeInTheDocument();
    expect(screen.getByText('원격 미연결')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /메모리/ })).not.toBeInTheDocument();
    expect(calls.find((c) => c.path === '/dashboard')!.search).toContain('projectId=p1');
  });

  it('조회가 실패하면 오류 상태를 보여 준다', async () => {
    renderApp('/', {
      'GET /dashboard': () => ({ status: 500, body: errorBody('internal', '서버 오류') }),
    });
    expect(await screen.findByText('서버 오류')).toBeInTheDocument();
  });
});

const decisionItem = (over: Partial<InboxItem> = {}): InboxItem => ({
  ticket: ticket(),
  projectName: 'shop-app',
  requestSummary: '요약',
  decision: {
    id: 'd1',
    ticketId: 't1',
    questionCommentId: 'c1',
    answerCommentId: null,
    mode: 'ask',
    stage: 'analyzing',
    summary: '서버 저장과 오프라인 중 무엇을 택할까요',
    options: [
      { no: 1, text: '오프라인 제외', recommended: true },
      { no: 2, text: '기기에도 저장', recommended: false },
    ],
    state: 'open',
    selectedOption: null,
    answeredAt: null,
    createdAt: 1,
  },
  approval: null,
  errorCommentId: null,
  ...over,
});

describe('내 응답 대기(S-03)', () => {
  it('비어 있으면 안내 문구를 보여 준다', async () => {
    renderApp('/inbox', { 'GET /inbox': () => ({ body: { items: [], count: 0 } }) });
    expect(await screen.findByText('답할 항목이 없습니다.')).toBeInTheDocument();
  });

  it('선택지를 누르면 확인 시트를 거쳐 selectedOption과 보충 설명을 보낸다', async () => {
    const user = userEvent.setup();
    const { calls } = renderApp('/inbox', {
      'GET /inbox': () => ({ body: { items: [decisionItem()], count: 1 } }),
      'POST /decisions/d1/answer': () => ({ status: 201, body: { accepted: true } }),
    });
    expect(await screen.findByText('서버 저장과 오프라인 중 무엇을 택할까요')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /1\. 오프라인 제외/ }));
    const dlg = await screen.findByRole('dialog');
    expect(within(dlg).getByText('1번을 선택합니다')).toBeInTheDocument();
    await user.type(within(dlg).getByRole('textbox'), '모바일은 나중에');
    await user.click(within(dlg).getByRole('button', { name: '보내기' }));
    await waitFor(() => expect(calls.some((c) => c.path === '/decisions/d1/answer')).toBe(true));
    const post = calls.find((c) => c.path === '/decisions/d1/answer')!;
    expect(post.body).toEqual({ selectedOption: 1, text: '모바일은 나중에' });
    expect(post.headers['Idempotency-Key']).toBeTruthy();
  });

  it('직접 입력은 빈 값이면 버튼이 비활성이고, 이미 답변됐으면 안내한다', async () => {
    const user = userEvent.setup();
    const { calls } = renderApp('/inbox', {
      'GET /inbox': () => ({ body: { items: [decisionItem()], count: 1 } }),
      'POST /decisions/d1/answer': () => ({ body: { accepted: false } }),
    });
    const send = await screen.findByRole('button', { name: '답변으로 보내기' });
    expect(send).toBeDisabled();
    await user.type(screen.getByRole('textbox'), '의견');
    expect(send).toBeEnabled();
    await user.click(send);
    await waitFor(() =>
      expect(calls.find((c) => c.path === '/decisions/d1/answer')!.body).toEqual({ text: '의견' }),
    );
    expect(await screen.findByText(/이미 답변된 질문입니다/)).toBeInTheDocument();
  });

  it('requiresResume이면 재개 버튼을 보여 주고 resume 액션을 보낸다', async () => {
    const user = userEvent.setup();
    const { calls } = renderApp('/inbox', {
      'GET /inbox': () => ({ body: { items: [decisionItem()], count: 1 } }),
      'POST /decisions/d1/answer': () => ({
        status: 201,
        body: { accepted: true, requiresResume: true },
      }),
      'POST /tickets/SHOP-13/actions/resume': () => ({ body: ticket() }),
    });
    await user.type(await screen.findByRole('textbox'), '답');
    await user.click(screen.getByRole('button', { name: '답변으로 보내기' }));
    await user.click(await screen.findByRole('button', { name: '재개' }));
    await waitFor(() => expect(calls.some((c) => c.path.endsWith('/actions/resume'))).toBe(true));
  });

  it('승인 항목은 검토 링크, 반영 승인은 S-28로 보낸다', async () => {
    const approval = (kind: 'spec' | 'apply') => ({
      id: 'a1',
      ticketId: 't2',
      kind,
      state: 'pending' as const,
      requestCommentId: 'c',
      commitSha: 'abc',
      documents: [],
      unresolvedCommentCount: 0,
    });
    renderApp('/inbox', {
      'GET /inbox': () => ({
        body: {
          items: [
            decisionItem({
              ticket: ticket({
                id: 't2',
                key: 'APP-2',
                waitingFor: 'approval',
                priority: 'medium',
              }),
              decision: null,
              approval: approval('spec'),
            }),
            decisionItem({
              ticket: ticket({
                id: 't3',
                key: 'DEV-7',
                waitingFor: 'approval',
                applyState: 'approval_waiting',
              }),
              decision: null,
              approval: approval('apply'),
            }),
          ],
          count: 2,
        },
      }),
    });
    const links = await screen.findAllByRole('link', { name: '검토' });
    expect(links[0]).toHaveAttribute('href', '/t/APP-2/approvals/a1');
    expect(links[1]).toHaveAttribute('href', '/t/DEV-7/apply');
  });
});

const run = (over: Partial<RunRecord> = {}): RunRecord => ({
  id: 'r1',
  jobId: 'j1',
  projectId: 'p1',
  ticketId: 't1',
  ticketKey: 'SHOP-13',
  sessionId: null,
  attemptNo: 2,
  status: 'running',
  interruptReason: null,
  persona: null,
  model: 'sonnet',
  exitCode: null,
  verifyExitCode: null,
  turns: 11,
  costUsd: null,
  headBefore: 'abcdef1234',
  headAfter: null,
  failureSummary: null,
  startedAt: Date.now() - 4 * 60_000,
  endedAt: null,
  ...over,
});

const runHandlers = (r: RunRecord = run()) => ({
  'GET /runs/r1': () => ({ body: { run: r, config: { a: 1 }, input: null, commandRuns: [] } }),
  'GET /tickets/SHOP-13': () => ({ body: { ...ticket(), allowedActions: ['stop'] } }),
});

const entry = (text: string, kind = 'text') => ({
  at: Date.now(),
  kind,
  text,
  toolName: null,
  truncated: false,
});

const streamSource = async (needle: string): Promise<FakeEventSource> =>
  waitFor(() => {
    const e = FakeEventSource.instances.find((i) => i.url.includes(needle));
    if (!e) throw new Error('스트림이 아직 열리지 않았습니다');
    return e;
  });

describe('실행 로그(S-08)', () => {
  it('스트림 항목을 문자로만 그리고 종류 필터를 적용한다', async () => {
    const user = userEvent.setup();
    renderApp('/runs/r1', runHandlers());
    expect(await screen.findByRole('heading', { name: 'run #2' })).toBeInTheDocument();
    const es = await streamSource('/runs/r1/stream');
    act(() => {
      es.open();
      es.emit('log.entry', entry('<b>테스트를 먼저 작성합니다</b>'), 1);
      es.emit('log.entry', { ...entry('Edit lib/auth.dart', 'tool'), toolName: 'Edit' }, 2);
      es.emit('log.entry', entry('경고 출력', 'stderr'), 3);
    });
    expect(await screen.findByText('<b>테스트를 먼저 작성합니다</b>')).toBeInTheDocument();
    expect(document.querySelector('.log-list b')).toBeNull();
    await user.click(screen.getByRole('button', { name: '오류' }));
    expect(screen.queryByText('Edit lib/auth.dart')).not.toBeInTheDocument();
    expect(screen.getByText('경고 출력')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '도구' }));
    expect(screen.getByText('Edit lib/auth.dart')).toBeInTheDocument();
  });

  it('원본 내려받기 링크와 중지 버튼을 보여 준다', async () => {
    renderApp('/runs/r1', runHandlers());
    expect(await screen.findByRole('button', { name: '중지' })).toBeInTheDocument();
    const prompt = screen.getByRole('link', { name: '프롬프트' });
    expect(prompt.getAttribute('href')).toBe('/api/v1/runs/r1/log?file=prompt');
  });

  it('log.end를 받으면 종료로 표시하고 연결을 닫는다', async () => {
    renderApp('/runs/r1', runHandlers());
    await screen.findByRole('heading', { name: 'run #2' });
    const es = await streamSource('/runs/r1/stream');
    act(() => {
      es.open();
      es.emit('log.end', { status: 'succeeded', exitCode: 0 }, 9);
    });
    await waitFor(() => expect(es.closed).toBe(true));
    expect(screen.getAllByText('종료').length).toBeGreaterThan(0);
  });

  it('닫힌 연결이 410이면 로그 만료를 보여 준다', async () => {
    renderApp('/runs/r1', {
      ...runHandlers(run({ status: 'succeeded', endedAt: Date.now() })),
      'GET /runs/r1/stream': () => ({ status: 410, body: errorBody('log_expired', '만료') }),
    });
    await screen.findByRole('heading', { name: 'run #2' });
    const es = await streamSource('/runs/r1/stream');
    act(() => {
      es.readyState = 2;
      es.onerror?.({});
    });
    expect(await screen.findByText('로그 보존 기간이 지났습니다.')).toBeInTheDocument();
  });

  it('닫힌 연결이 429면 스트림 초과를 안내한다', async () => {
    renderApp('/runs/r1', {
      ...runHandlers(),
      'GET /runs/r1/stream': () => ({ status: 429, body: errorBody('too_many_streams', '초과') }),
    });
    await screen.findByRole('heading', { name: 'run #2' });
    const es = await streamSource('/runs/r1/stream');
    act(() => {
      es.readyState = 2;
      es.onerror?.({});
    });
    expect(await screen.findByText(/다른 탭을 닫아 주세요/)).toBeInTheDocument();
  });

  it('직접 다시 열 때 마지막 위치(lastEventId)를 보낸다', async () => {
    renderApp('/runs/r1', {
      ...runHandlers(),
      'GET /runs/r1/stream': () => ({ status: 200, body: {} }),
    });
    await screen.findByRole('heading', { name: 'run #2' });
    const es = await streamSource('/runs/r1/stream');
    act(() => {
      es.open();
      es.emit('log.entry', entry('a'), 120);
      es.emit('log.entry', entry('b'), 340);
      es.readyState = 2;
      es.onerror?.({});
    });
    await waitFor(
      () => {
        const next = FakeEventSource.instances.at(-1)!;
        expect(next).not.toBe(es);
        expect(next.url).toContain('lastEventId=340');
        expect(next.url).toContain('/runs/r1/stream');
      },
      { timeout: 6000 },
    );
  });

  it('명령 실행은 /command-runs 스트림을 연다', async () => {
    renderApp('/command-runs/c1', {});
    expect(await screen.findByRole('heading', { name: '명령 실행' })).toBeInTheDocument();
    await streamSource('/command-runs/c1/stream');
  });
});

describe('로그(S-19·S-20)', () => {
  it('run 탭은 프로젝트의 run을 표로 보여 주고 실패한 run에 장애 티켓 링크를 둔다', async () => {
    const { calls } = renderApp('/p/shop/logs', {
      'GET /runs': () => ({
        body: {
          items: [
            run({
              id: 'r1',
              status: 'failed',
              failureSummary: '검증 실패',
              endedAt: Date.now(),
              exitCode: 1,
            }),
            run({ id: 'r2', status: 'succeeded', endedAt: Date.now() }),
          ],
          nextCursor: null,
        },
      }),
    });
    expect(await screen.findByText(/검증 실패/)).toBeInTheDocument();
    expect(calls.find((c) => c.path === '/runs')!.search).toContain('projectId=p1');
    const create = screen.getByRole('link', { name: '장애 티켓 만들기' });
    expect(create.getAttribute('href')).toContain('/p/shop/tickets/new?');
    expect(screen.getAllByRole('link', { name: '로그' })[0]).toHaveAttribute('href', '/runs/r1');
  });

  it('명령 탭은 티켓키를 입력해야 조회한다', async () => {
    const user = userEvent.setup();
    const { calls } = renderApp('/p/shop/logs?tab=command', {
      'GET /command-runs': () => ({
        body: {
          items: [
            {
              id: 'c1',
              jobId: 'j1',
              runId: null,
              kind: 'verify',
              command: 'npm test',
              status: 'failed',
              interruptReason: null,
              exitCode: 1,
              startedAt: Date.now(),
              endedAt: Date.now(),
            },
          ],
          nextCursor: null,
        },
      }),
    });
    expect(
      await screen.findByText('명령 로그를 볼 티켓키(예: SHOP-12)를 입력하세요.'),
    ).toBeInTheDocument();
    expect(calls.some((c) => c.path === '/command-runs')).toBe(false);
    await user.type(screen.getByLabelText('티켓키로 검색'), 'SHOP-12');
    await user.click(screen.getByRole('button', { name: '조회' }));
    expect(await screen.findByText('npm test')).toBeInTheDocument();
    expect(calls.find((c) => c.path === '/command-runs')!.search).toContain('ticketId=SHOP-12');
  });

  it('실패한 티켓 탭은 waitingFor=action으로 조회하고 진단 내려받기를 둔다', async () => {
    const { calls } = renderApp('/p/shop/logs?tab=failed', {
      'GET /tickets': () => ({
        body: {
          items: [ticket({ waitingFor: 'action', holdReason: 'failed' })],
          nextCursor: null,
        },
      }),
    });
    const dl = await screen.findByRole('link', { name: '진단 내려받기' });
    expect(dl.getAttribute('href')).toBe('/api/v1/tickets/SHOP-13/diagnostics');
    const q = calls.find((c) => c.path === '/tickets')!.search;
    expect(q).toContain('waitingFor=action');
    expect(q).toContain('projectId=p1');
  });

  it('감사 로그는 필터 결과가 없으면 초기화를 보여 주고 전후 값을 펼친다', async () => {
    const user = userEvent.setup();
    renderApp('/logs/audit?result=denied', {
      'GET /audit-logs': (c) =>
        c.search.includes('result=denied')
          ? { body: { items: [], nextCursor: null } }
          : {
              body: {
                items: [
                  {
                    id: 'a1',
                    actorType: 'user',
                    actorId: 'admin',
                    action: 'settings.update',
                    targetType: 'project',
                    targetId: 'p1',
                    projectId: 'p1',
                    before: { x: 1 },
                    after: { x: 2 },
                    result: 'success',
                    ip: '1.2.3.4',
                    createdAt: Date.now(),
                  },
                ],
                nextCursor: null,
              },
            },
    });
    await user.click(await screen.findByRole('button', { name: '필터 초기화' }));
    expect(await screen.findByText('settings.update')).toBeInTheDocument();
    expect(screen.getByText('1.2.3.4')).toBeInTheDocument();
  });

  it('발송 로그는 실패한 발송만 조회한다', async () => {
    const { calls } = renderApp('/logs/notifications', {
      'GET /notification-deliveries': () => ({
        body: {
          items: [
            {
              id: 'n1',
              notificationId: 'x',
              channel: 'slack',
              state: 'failed',
              attemptCount: 4,
              lastError: 'not_in_channel',
              sentAt: null,
            },
          ],
          nextCursor: null,
        },
      }),
    });
    expect(await screen.findByText('not_in_channel')).toBeInTheDocument();
    expect(calls.find((c) => c.path === '/notification-deliveries')!.search).toContain(
      'state=failed',
    );
  });
});

describe('자가 장애(S-27) [FR-UI-27]', () => {
  const status = {
    enabled: true,
    autoApply: false,
    updater: 'not_installed',
    version: { tag: 'devserver-v0.3.1', commit: null },
    systemProjectStatus: 'active',
    openByGrade: { critical: 1, low: 2 },
    approvalWaiting: 1,
    suppressed24h: 4,
    currentUpdate: null,
  };

  it('요약·안내와 장애 티켓 목록을 보여 주고, 승인 대기는 S-28 링크로 보낸다', async () => {
    renderApp('/incidents', {
      'GET /self-heal/status': () => ({ body: status }),
      'GET /tickets': () => ({
        body: {
          items: [
            ticket({
              id: 't9',
              key: 'DEV-9',
              title: '통계 API 예외',
              origin: 'system',
              grade: 'low',
              status: 'done',
              waitingFor: 'approval',
              applyState: 'approval_waiting',
            }),
            ticket({
              id: 't10',
              key: 'DEV-10',
              title: '서버 재시작 반복',
              origin: 'system',
              grade: 'critical',
              status: 'implementing',
              waitingFor: 'none',
            }),
          ],
          nextCursor: null,
        },
      }),
    });
    expect(await screen.findByRole('link', { name: 'DEV-9' })).toHaveAttribute('href', '/t/DEV-9');
    expect(screen.getByText(/자동 반영 꺼짐/)).toBeInTheDocument();
    expect(
      screen.getByText(/긴급 1 · 높음 0 · 보통 0 · 낮음 2 · 반영 승인 대기 1/),
    ).toBeInTheDocument();
    expect(screen.getByRole('link', { name: '검토' })).toHaveAttribute('href', '/t/DEV-9/apply');
    expect(screen.getByRole('button', { name: '확인' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /롤백|티켓 만들기/ })).not.toBeInTheDocument();
  });
});

describe('운영 반영 승인(S-28) [FR-UI-27]', () => {
  const view = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
    applyState: 'approval_waiting',
    approval: {
      id: 'ap1',
      ticketId: 't9',
      kind: 'apply',
      state: 'pending',
      requestCommentId: 'c',
      commitSha: '9f8e7d6aaaa',
      documents: [],
      unresolvedCommentCount: 0,
    },
    fromCommitSha: 'a1b2c3daaaa',
    toCommitSha: '9f8e7d6aaaa',
    conditions: [
      { id: 'AA-1', passed: false, detail: '등급이 낮음이 아님' },
      { id: 'AA-2', passed: true, detail: '' },
    ],
    commits: [
      {
        sha: '1111111aaaa',
        ticketKey: 'DEV-9',
        isMerge: false,
        subject: 'fix: 수정',
        committedAt: 1,
      },
    ],
    hasMigration: false,
    protectedFiles: ['apps/server/src/db/ticket.ts'],
    updater: 'ok',
    updates: [],
    ...over,
  });
  const diff = {
    files: [
      {
        path: 'apps/server/src/db/ticket.ts',
        oldPath: null,
        patch: '@@ -1 +1,2 @@\n a\n+b\n',
        linesAdded: 1,
        linesDeleted: 0,
        protectedArea: 'db',
      },
    ],
    truncated: false,
  };

  it('보호 파일을 확인해야 승인 버튼이 켜지고, 확인 창에서 acknowledgeProtected를 보낸다', async () => {
    let posted: unknown = null;
    renderApp('/t/DEV-9/apply', {
      'GET /tickets/DEV-9/apply': () => ({ body: view() }),
      'GET /tickets/DEV-9/apply/diff': () => ({ body: diff }),
      'POST /approvals/ap1/approve': (req: { body?: unknown }) => {
        posted = req.body;
        return { body: {} };
      },
    });
    const approve = await screen.findByRole('button', { name: '반영 승인' });
    expect(screen.getByText('불충족: AA-1')).toBeInTheDocument();
    expect(approve).toBeDisabled();
    await userEvent.click(screen.getByRole('checkbox', { name: /위 파일을 확인했습니다/ }));
    expect(approve).toBeEnabled();
    await userEvent.click(approve);
    await userEvent.click(await screen.findByRole('button', { name: '승인' }));
    await waitFor(() => expect(posted).toMatchObject({ acknowledgeProtected: true }));
  });

  it('업데이트 프로세스가 정상이 아니면 승인을 끄고 수동 안내를 보인다', async () => {
    renderApp('/t/DEV-9/apply', {
      'GET /tickets/DEV-9/apply': () => ({
        body: view({ updater: 'not_installed', protectedFiles: [] }),
      }),
      'GET /tickets/DEV-9/apply/diff': () => ({ body: { files: [], truncated: false } }),
    });
    expect(await screen.findByText(/수동 업데이트/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '반영 승인' })).toBeDisabled();
  });

  it('거부는 사유가 있어야 보낼 수 있다', async () => {
    renderApp('/t/DEV-9/apply', {
      'GET /tickets/DEV-9/apply': () => ({ body: view({ protectedFiles: [] }) }),
      'GET /tickets/DEV-9/apply/diff': () => ({ body: { files: [], truncated: false } }),
    });
    await userEvent.click(await screen.findByRole('button', { name: '반영 거부…' }));
    expect(screen.getByRole('button', { name: '거부' })).toBeDisabled();
  });
});
