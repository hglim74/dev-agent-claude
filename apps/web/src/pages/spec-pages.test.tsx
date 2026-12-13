// @vitest-environment jsdom
import '../test/dom';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { errorBody } from '../test/fake-api';
import { renderApp } from '../test/render';
import {
  changeRequestLink,
  defaultDocument,
  groupTree,
  parsePatch,
  restoreRequestLink,
  splitRows,
  type SpecDocument,
  type SpecFile,
} from './spec-model';

// Step 43: spec 문서·편집·이력·diff·승인 화면(S-09, S-14~16).

const doc = (over: Partial<SpecDocument> = {}): SpecDocument => ({
  path: 'spec/auth.md',
  category: 'spec',
  title: '인증',
  blobSha: 'a'.repeat(40),
  version: 'v3',
  defaultVersion: null,
  approvalStatus: 'approved',
  revisingTicketKeys: [],
  hasUncommitted: false,
  deletedAt: null,
  updatedAt: 1,
  ...over,
});

const file = (over: Partial<SpecFile> = {}, d: Partial<SpecDocument> = {}): SpecFile => ({
  document: doc(d),
  content: '# 인증\n\n로그인 5회\n',
  commitSha: 'c'.repeat(40),
  editable: false,
  notEditableReason: '기본 브랜치는 직접 편집할 수 없습니다.',
  anchors: [],
  rendered: {
    html: '<h1 id="auth">인증</h1><p>로그인 5회 <a href="#" data-spec-path="spec/api.md">API</a></p>',
    toc: [{ level: 1, text: '인증', id: 'auth' }],
    brokenLinks: [],
  },
  ...over,
});

describe('spec 순수 함수', () => {
  it('통합 diff를 줄 번호와 함께 읽고 좌우 보기로 묶는다', () => {
    const lines = parsePatch('--- a/x\n+++ b/x\n@@ -1,2 +1,2 @@\n 같음\n-옛\n+새\n');
    expect(lines.filter((l) => l.kind === 'del')[0]).toMatchObject({ oldNo: 2, text: '옛' });
    expect(lines.filter((l) => l.kind === 'add')[0]).toMatchObject({ newNo: 2, text: '새' });
    const rows = splitRows(lines);
    expect(rows.at(-1)).toMatchObject({ left: { text: '옛' }, right: { text: '새' } });
  });

  it('트리를 spec / 가이드·결정으로 나누고 README를 먼저 연다', () => {
    const items = [
      doc({ path: 'decisions.md', category: 'decisions' }),
      doc({ path: 'spec/a.md' }),
      doc({ path: 'spec/README.md', category: 'index' }),
    ];
    const g = groupTree(items);
    expect(g.spec.map((d) => d.path)).toEqual(['spec/a.md', 'spec/README.md']);
    expect(g.guide.map((d) => d.path)).toEqual(['decisions.md']);
    expect(defaultDocument(items)).toBe('spec/README.md');
    expect(defaultDocument([])).toBeNull();
  });

  it('수정 요청·복원 요청 링크는 경로·버전·commit을 설명에 채운다', () => {
    const u = new URL(changeRequestLink('shop', 'spec/auth.md', '로그인 5회'), 'http://x');
    expect(u.pathname).toBe('/p/shop/tickets/new');
    expect(u.searchParams.get('type')).toBe('issue');
    expect(u.searchParams.get('description')).toContain('spec/auth.md');
    expect(u.searchParams.get('description')).toContain('> 로그인 5회');
    const r = new URL(restoreRequestLink('shop', 'spec/auth.md', 'v2', 'abc1234'), 'http://x');
    expect(r.searchParams.get('description')).toMatch(/v2[\s\S]*abc1234/);
  });
});

describe('spec 문서 화면 (S-14)', () => {
  const handlers = (f: SpecFile) => ({
    'GET /projects/shop/spec/branches': () => ({
      body: { items: [{ ref: 'default', ticketKey: null, title: '기본 브랜치 (main)' }] },
    }),
    'GET /projects/shop/spec/tree': () => ({
      body: {
        headCommit: 'c',
        syncedAt: Date.now(),
        syncError: null,
        items: [
          doc({ path: 'spec/README.md', category: 'index', title: '색인', approvalStatus: null }),
          doc({ approvalStatus: 'draft', revisingTicketKeys: ['SHOP-12'], hasUncommitted: true }),
        ],
      },
    }),
    'GET /projects/shop/spec/file': () => ({ body: f }),
  });

  it('트리 배지를 보이고 기본 브랜치에서는 "수정 요청"을, 초안에는 "현재 내용 승인"을 보인다', async () => {
    const user = userEvent.setup();
    const { calls } = renderApp('/p/shop/spec?path=spec/auth.md', {
      ...handlers(file({}, { approvalStatus: 'draft', hasUncommitted: true })),
      'POST /projects/shop/spec/approve-current': () => ({ body: doc() }),
    });
    expect(await screen.findByRole('heading', { name: /인증 v3/ })).toBeInTheDocument();
    const tree = screen.getByRole('navigation', { name: '문서 트리' });
    expect(within(tree).getByText('SHOP-12에서 개정 중')).toBeInTheDocument();
    expect(within(tree).getAllByText('미커밋 변경').length).toBeGreaterThan(0);
    expect(screen.getByRole('link', { name: '수정 요청' })).toHaveAttribute(
      'href',
      expect.stringContaining('/p/shop/tickets/new'),
    );
    expect(screen.queryByRole('link', { name: '편집' })).toBeNull();

    await user.click(screen.getByRole('button', { name: '현재 내용 승인' }));
    const dlg = await screen.findByRole('dialog');
    await user.click(within(dlg).getByRole('button', { name: '현재 내용 승인' }));
    await waitFor(() => {
      const c = calls.find((x) => x.path === '/projects/shop/spec/approve-current');
      expect(c?.body).toEqual({ path: 'spec/auth.md', blobSha: 'a'.repeat(40) });
    });
  });

  it('편집 가능한 티켓 브랜치에서는 편집 링크를 보인다', async () => {
    renderApp('/p/shop/spec?ref=SHOP-12&path=spec/auth.md', {
      ...handlers(file({ editable: true, notEditableReason: null })),
    });
    const edit = await screen.findByRole('link', { name: '편집' });
    expect(edit).toHaveAttribute('href', '/t/SHOP-12/spec/edit?path=spec%2Fauth.md');
  });

  it('1MB 초과 파일은 렌더링 대신 원문 받기를 제공한다', async () => {
    renderApp('/p/shop/spec?path=spec/big.md', {
      ...handlers(file()),
      'GET /projects/shop/spec/file': () => ({
        status: 413,
        body: errorBody('file_too_large', '1MB 초과'),
      }),
    });
    expect(await screen.findByText(/1MB를 넘는 파일/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: '원문 받기' })).toHaveAttribute(
      'href',
      expect.stringContaining('/spec/raw'),
    );
  });
});

const ticket = (over: Record<string, unknown> = {}) => ({
  id: 't1',
  projectId: 'p1',
  key: 'SHOP-12',
  title: '새 기능',
  type: 'new_dev',
  status: 'spec_approval',
  waitingFor: 'approval',
  ...over,
});

describe('spec 편집 화면 (S-15)', () => {
  it('변경 요약을 넣어 저장하고, 편집 충돌이면 두 내용을 보여 준다', async () => {
    const user = userEvent.setup();
    let attempts = 0;
    const { calls } = renderApp('/t/SHOP-12/spec/edit?path=spec/auth.md', {
      'GET /tickets/SHOP-12': () => ({ body: ticket() }),
      'GET /projects/p1/spec/file': () => ({
        body: file({ editable: true, notEditableReason: null }, { blobSha: 'a'.repeat(40) }),
      }),
      'PUT /tickets/SHOP-12/spec/file': () => {
        attempts++;
        return attempts === 1
          ? {
              status: 409,
              body: errorBody('edit_conflict', '충돌', {
                current: {
                  path: 'spec/auth.md',
                  blobSha: 'b'.repeat(40),
                  content: '# 다른 사람이 고침\n',
                },
              }),
            }
          : {
              body: {
                commitSha: 'd',
                blobSha: 'e',
                version: 'v3+1',
                expiredApprovalId: null,
                newApprovalId: null,
              },
            };
      },
    });
    const editor = await screen.findByRole('textbox', { name: '편집' });
    await user.clear(editor);
    await user.type(editor, '# 인증 새 내용');
    const save = screen.getByRole('button', { name: '저장' });
    expect(save).toBeDisabled(); // 변경 요약이 필수다
    await user.type(screen.getByLabelText(/변경 요약/), '잠금 횟수 변경');
    await user.click(save);
    expect(await screen.findByText('편집을 시작한 뒤 문서가 바뀌었습니다.')).toBeInTheDocument();
    expect(screen.getByText('# 다른 사람이 고침')).toBeInTheDocument();
    expect(calls.filter((c) => c.method === 'PUT')).toHaveLength(1);
    await user.click(screen.getByRole('button', { name: '최신으로 다시 편집' }));
    expect(await screen.findByDisplayValue('# 다른 사람이 고침')).toBeInTheDocument();
  });

  it('편집할 수 없으면 사유와 "수정 요청"을 보인다', async () => {
    renderApp('/t/SHOP-12/spec/edit?path=spec/auth.md', {
      'GET /tickets/SHOP-12': () => ({ body: ticket({ status: 'planning', waitingFor: 'none' }) }),
      'GET /projects/p1/spec/file': () => ({
        body: file({
          editable: false,
          notEditableReason: '지금 티켓 상태에서는 편집할 수 없습니다.',
        }),
      }),
    });
    expect(await screen.findByText('지금 티켓 상태에서는 편집할 수 없습니다.')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: '수정 요청' })).toBeInTheDocument();
    expect(screen.queryByRole('textbox')).toBeNull();
  });
});

const approval = (over: Record<string, unknown> = {}) => ({
  id: 'a1',
  ticketId: 't1',
  kind: 'spec',
  state: 'pending',
  requestCommentId: 'c1',
  commitSha: 'abcdef1234567',
  documents: [{ path: 'spec/auth.md', blobSha: 'a'.repeat(40) }],
  unresolvedCommentCount: 0,
  ...over,
});

const diffBody = {
  files: [
    {
      path: 'spec/auth.md',
      oldPath: null,
      oldContent: '',
      newContent: '',
      patch: '--- a/spec/auth.md\n+++ b/spec/auth.md\n@@ -1,1 +1,1 @@\n-로그인 5회\n+로그인 3회\n',
      linesAdded: 1,
      linesDeleted: 1,
    },
  ],
};

describe('승인 화면 (S-09)', () => {
  it('diff를 보여 주고 확인 시트를 거쳐 승인한다', async () => {
    const user = userEvent.setup();
    const { calls } = renderApp('/t/SHOP-12/approvals/a1', {
      'GET /tickets/SHOP-12': () => ({ body: ticket() }),
      'GET /approvals/a1': () => ({ body: approval() }),
      'GET /projects/p1/spec/diff': () => ({ body: diffBody }),
      'POST /approvals/a1/approve': () => ({ body: {} }),
    });
    expect(await screen.findByText('로그인 3회')).toBeInTheDocument();
    expect(screen.getByText('로그인 5회')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '승인' }));
    await user.click(await screen.findByRole('button', { name: '승인 확정' }));
    await waitFor(() => {
      const c = calls.find((x) => x.path === '/approvals/a1/approve');
      expect(c?.body).toEqual({ commitSha: 'abcdef1234567' });
    });
  });

  it('미해결 코멘트가 있으면 건수를 보여 주고 "그래도 승인"에서 acknowledgeUnresolved를 보낸다', async () => {
    const user = userEvent.setup();
    let n = 0;
    const { calls } = renderApp('/t/SHOP-12/approvals/a1', {
      'GET /tickets/SHOP-12': () => ({ body: ticket() }),
      'GET /approvals/a1': () => ({ body: approval({ unresolvedCommentCount: 2 }) }),
      'GET /projects/p1/spec/diff': () => ({ body: diffBody }),
      'POST /approvals/a1/approve': () => {
        n++;
        return n === 1
          ? {
              status: 409,
              body: errorBody('unresolved_comments', '해결되지 않은 문서 코멘트가 2건 있습니다.', {
                details: [{ path: 'acknowledgeUnresolved', message: '2건' }],
              }),
            }
          : { body: {} };
      },
    });
    await screen.findByText('로그인 3회');
    expect(screen.getAllByText(/미해결 코멘트 2/).length).toBeGreaterThan(0);
    await user.click(screen.getByRole('button', { name: '승인' }));
    await user.click(await screen.findByRole('button', { name: '승인 확정' }));
    expect(await screen.findByText(/2건 있습니다. 그래도 승인할까요/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '그래도 승인' }));
    await waitFor(() => {
      const posts = calls.filter((x) => x.path === '/approvals/a1/approve');
      expect(posts[1]?.body).toEqual({ commitSha: 'abcdef1234567', acknowledgeUnresolved: true });
    });
  });

  it('반려는 사유가 있어야 활성화되고, 만료된 요청은 버튼을 끈다', async () => {
    const user = userEvent.setup();
    const { calls } = renderApp('/t/SHOP-12/approvals/a1', {
      'GET /tickets/SHOP-12': () => ({ body: ticket() }),
      'GET /approvals/a1': () => ({ body: approval() }),
      'GET /projects/p1/spec/diff': () => ({ body: diffBody }),
      'POST /approvals/a1/reject': () => ({ body: {} }),
    });
    await screen.findByText('로그인 3회');
    await user.click(screen.getByRole('button', { name: '반려…' }));
    const submit = await screen.findByRole('button', { name: '반려' });
    expect(submit).toBeDisabled();
    await user.type(screen.getByLabelText('사유'), '범위가 너무 넓음');
    await user.click(submit);
    await waitFor(() => {
      const c = calls.find((x) => x.path === '/approvals/a1/reject');
      expect(c?.body).toEqual({ commitSha: 'abcdef1234567', reason: '범위가 너무 넓음' });
    });
  });

  it('만료된 요청은 승인·반려를 막고 최신 요청 링크를 안내한다', async () => {
    renderApp('/t/SHOP-12/approvals/a1', {
      'GET /tickets/SHOP-12': () => ({ body: ticket() }),
      'GET /approvals/a1': () => ({ body: approval({ state: 'expired' }) }),
      'GET /tickets/SHOP-12/approvals': () => ({
        body: { items: [approval({ id: 'a2', state: 'pending' })] },
      }),
      'GET /projects/p1/spec/diff': () => ({ body: diffBody }),
    });
    expect(await screen.findByText(/만료된 요청입니다/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '승인' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '반려…' })).toBeDisabled();
    expect(await screen.findByRole('link', { name: '최신 요청 열기' })).toHaveAttribute(
      'href',
      '/t/SHOP-12/approvals/a2',
    );
  });
});

describe('이력·diff 화면 (S-16)', () => {
  it('이력 행에서 복원 요청 링크를 보이고(기본 브랜치), 두 행을 골라 비교로 이동한다', async () => {
    const user = userEvent.setup();
    const rev = (sha: string, version: string, at: number) => ({
      commitSha: sha.repeat(40).slice(0, 40),
      path: 'spec/auth.md',
      previousPath: null,
      version,
      action: 'edit',
      summary: `${version} 변경`,
      author: 'admin',
      ticketKey: null,
      runId: null,
      approvalStatus: null,
      linesAdded: 2,
      linesDeleted: 1,
      createdAt: at,
    });
    renderApp('/p/shop/spec/history?path=spec/auth.md', {
      'GET /projects/p1/spec/history': () => ({
        body: { items: [rev('b', 'v2', 200), rev('a', 'v1', 100)], nextCursor: null },
      }),
      'GET /projects/p1/spec/diff': () => ({ body: diffBody }),
    });
    expect(await screen.findByText('v2 변경')).toBeInTheDocument();
    expect(screen.getAllByRole('link', { name: '복원 요청' })).toHaveLength(2);
    expect(screen.getAllByText('티켓 없음').length).toBeGreaterThan(0);
    await user.click(screen.getByRole('checkbox', { name: 'v2 비교' }));
    await user.click(screen.getByRole('checkbox', { name: 'v1 비교' }));
    await user.click(screen.getByRole('button', { name: '비교' }));
    expect(await screen.findByText('로그인 3회')).toBeInTheDocument();
  });
});
