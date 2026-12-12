// @vitest-environment jsdom
import '../test/dom';
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { ApiClient } from '../api/client';
import { ApiRequestError } from '../api/errors';
import { ConfirmDialog } from './ConfirmDialog';
import { ConflictNotice } from './ConflictNotice';
import { Dialog } from './Dialog';
import { ReauthDialog } from './ReauthDialog';
import { ToastProvider, useToast } from './Toast';
import { EmptyState, ErrorState, Skeleton } from './states';
import { errorBody, makeFakeFetch } from '../test/fake-api';
import { clearDrafts, DRAFT_PREFIX } from '../auth/session';
import { DRAFT_INTERVAL_MS, loadDraft, useDraft } from '../app/drafts';

function Opener(): React.ReactNode {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        열기
      </button>
      {open ? (
        <ConfirmDialog
          title="삭제 확인"
          impact="티켓 3개가 삭제됩니다."
          confirmLabel="삭제"
          danger
          onConfirm={() => setOpen(false)}
          onClose={() => setOpen(false)}
        />
      ) : null}
    </>
  );
}

describe('Dialog·ConfirmDialog (13 11절)', () => {
  it('기본 포커스는 닫기, Esc로 닫고 원래 버튼으로 돌아간다', async () => {
    const user = userEvent.setup();
    render(<Opener />);
    const opener = screen.getByRole('button', { name: '열기' });
    await user.click(opener);
    const dlg = screen.getByRole('alertdialog', { name: '삭제 확인' });
    expect(dlg).toHaveAccessibleDescription('티켓 3개가 삭제됩니다.');
    expect(screen.getByRole('button', { name: '닫기' })).toHaveFocus();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(opener).toHaveFocus();
  });

  it('Tab 포커스를 대화상자 안에 가둔다', async () => {
    const user = userEvent.setup();
    render(
      <Dialog title="t" onClose={() => undefined} footer={<button type="button">확정</button>}>
        <input aria-label="값" />
      </Dialog>,
    );
    expect(screen.getByRole('button', { name: '닫기' })).toHaveFocus();
    await user.tab();
    expect(screen.getByRole('button', { name: '확정' })).toHaveFocus();
    await user.tab();
    expect(screen.getByLabelText('값')).toHaveFocus();
    await user.tab({ shift: true });
    expect(screen.getByRole('button', { name: '확정' })).toHaveFocus();
  });
});

describe('ReauthDialog', () => {
  it('성공하면 콜백만 부른다(원래 요청 자동 실행 없음)', async () => {
    const user = userEvent.setup();
    const { fetch, calls } = makeFakeFetch({
      'POST /auth/reauth': () => ({ body: { reauthUntil: 123 } }),
    });
    const onDone = vi.fn();
    render(
      <ReauthDialog
        client={new ApiClient({ fetchImpl: fetch })}
        onDone={onDone}
        onClose={() => undefined}
      />,
    );
    await user.type(screen.getByLabelText('암호'), 'pw');
    await user.type(screen.getByLabelText('인증 코드'), '123456');
    await user.click(screen.getByRole('button', { name: '확인' }));
    await vi.waitFor(() => expect(onDone).toHaveBeenCalledWith(123));
    expect(calls).toHaveLength(1);
    expect(calls[0]!.body).toEqual({ password: 'pw', code: '123456' });
  });

  it('실패 문구는 같고 입력은 남긴다', async () => {
    const user = userEvent.setup();
    const { fetch } = makeFakeFetch({
      'POST /auth/reauth': () => ({ status: 403, body: errorBody('reauth_failed', '틀림') }),
    });
    render(
      <ReauthDialog
        client={new ApiClient({ fetchImpl: fetch })}
        onDone={vi.fn()}
        onClose={() => undefined}
      />,
    );
    await user.type(screen.getByLabelText('암호'), 'pw');
    await user.click(screen.getByRole('button', { name: '확인' }));
    expect(await screen.findByText('재인증할 수 없습니다.')).toBeInTheDocument();
    expect(screen.getByLabelText('암호')).toHaveValue('pw');
  });
});

describe('상태 컴포넌트 (13 10절)', () => {
  it('Skeleton은 300ms 안에는 아무것도 그리지 않고, 10초 뒤 다시 시도를 보여 준다', () => {
    vi.useFakeTimers();
    try {
      const retry = vi.fn();
      const { container } = render(<Skeleton onRetry={retry} />);
      expect(container).toBeEmptyDOMElement();
      act(() => void vi.advanceTimersByTime(300));
      expect(screen.getByRole('status')).toBeInTheDocument();
      expect(screen.queryByText(/응답이 늦습니다/)).toBeNull();
      act(() => void vi.advanceTimersByTime(10_000));
      expect(screen.getByText(/응답이 늦습니다/)).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it('EmptyState: 필터 결과 없음은 초기화 버튼', async () => {
    const user = userEvent.setup();
    const reset = vi.fn();
    render(<EmptyState filtered onResetFilter={reset} />);
    expect(screen.getByText('조건에 맞는 항목이 없습니다.')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '필터 초기화' }));
    expect(reset).toHaveBeenCalled();
  });

  it('ErrorState: 서버 메시지·요청 번호·다시 시도', async () => {
    const user = userEvent.setup();
    const retry = vi.fn();
    const err = new ApiRequestError({
      status: 500,
      code: 'internal_error',
      message: '서버 오류',
      requestId: 'R-1',
    });
    render(
      <MemoryRouter>
        <ErrorState error={err} onRetry={retry} stale />
      </MemoryRouter>,
    );
    expect(screen.getByText('서버 오류')).toBeInTheDocument();
    expect(screen.getByText('R-1')).toBeInTheDocument();
    expect(screen.getByText('갱신 실패')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '다시 시도' }));
    expect(retry).toHaveBeenCalled();
  });

  it('ErrorState: 404·429·setup_required', () => {
    const { rerender } = render(
      <MemoryRouter>
        <ErrorState error={new ApiRequestError({ status: 404, code: 'not_found', message: 'x' })} />
      </MemoryRouter>,
    );
    expect(screen.getByText('삭제되었거나 없는 항목입니다.')).toBeInTheDocument();
    rerender(
      <MemoryRouter>
        <ErrorState
          error={
            new ApiRequestError({ status: 429, code: 'rate_limited', message: 'x', retryAfter: 7 })
          }
        />
      </MemoryRouter>,
    );
    expect(screen.getByText(/7초 뒤에 다시 시도/)).toBeInTheDocument();
    rerender(
      <MemoryRouter>
        <ErrorState
          error={new ApiRequestError({ status: 503, code: 'setup_required', message: 'x' })}
        />
      </MemoryRouter>,
    );
    expect(screen.getByText('devserver admin create')).toBeInTheDocument();
  });

  it('ConflictNotice는 최신 값을 보여 주고 입력은 건드리지 않는다', async () => {
    const user = userEvent.setup();
    const re = vi.fn();
    const err = new ApiRequestError({
      status: 412,
      code: 'version_conflict',
      message: 'x',
      current: { title: '새' },
    });
    render(<ConflictNotice error={err} onRecheck={re} />);
    expect(screen.getByRole('alert')).toHaveTextContent('다른 곳에서 변경되었습니다');
    expect(screen.getByText(/"title": "새"/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '최신 값으로 다시 확인' }));
    expect(re).toHaveBeenCalled();
  });
});

describe('Toast', () => {
  function Trigger(): React.ReactNode {
    const t = useToast();
    return (
      <>
        <button type="button" onClick={() => t.success('저장했습니다')}>
          성공
        </button>
        <button type="button" onClick={() => t.error('실패했습니다')}>
          오류
        </button>
      </>
    );
  }
  it('성공은 3초 뒤 사라지고 오류는 닫을 때까지 남는다', () => {
    vi.useFakeTimers();
    try {
      render(
        <ToastProvider>
          <Trigger />
        </ToastProvider>,
      );
      act(() => screen.getByRole('button', { name: '성공' }).click());
      act(() => screen.getByRole('button', { name: '오류' }).click());
      expect(screen.getByText('저장했습니다')).toBeInTheDocument();
      act(() => void vi.advanceTimersByTime(3100));
      expect(screen.queryByText('저장했습니다')).toBeNull();
      expect(screen.getByText('실패했습니다')).toBeInTheDocument();
      act(() => screen.getByRole('button', { name: '알림 닫기' }).click());
      expect(screen.queryByText('실패했습니다')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('임시 저장 (13 4절 7항)', () => {
  function Form(): React.ReactNode {
    const [v, setV] = useState(loadDraft('c1'));
    useDraft('c1', v);
    return <textarea aria-label="코멘트" value={v} onChange={(e) => setV(e.target.value)} />;
  }
  it('5초 간격으로 저장하고 로그아웃 정리로 모두 지운다', () => {
    vi.useFakeTimers();
    try {
      render(<Form />);
      const ta = screen.getByLabelText('코멘트');
      act(() => {
        // 제어 컴포넌트라 이벤트로 값을 넣는다.
        const setter = Object.getOwnPropertyDescriptor(
          HTMLTextAreaElement.prototype,
          'value',
        )!.set!;
        setter.call(ta, '작성 중');
        ta.dispatchEvent(new Event('input', { bubbles: true }));
      });
      expect(localStorage.getItem(`${DRAFT_PREFIX}c1`)).toBeNull();
      act(() => void vi.advanceTimersByTime(DRAFT_INTERVAL_MS));
      expect(localStorage.getItem(`${DRAFT_PREFIX}c1`)).toBe('작성 중');
      localStorage.setItem('other', 'keep');
      clearDrafts();
      expect(localStorage.getItem(`${DRAFT_PREFIX}c1`)).toBeNull();
      expect(localStorage.getItem('other')).toBe('keep');
    } finally {
      vi.useRealTimers();
    }
  });
});
