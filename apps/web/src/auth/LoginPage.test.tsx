// @vitest-environment jsdom
import '../test/dom';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { errorBody } from '../test/fake-api';
import { renderApp, SESSION } from '../test/render';

const anon = {
  'GET /session': () => ({ status: 401, body: errorBody('unauthenticated', '로그인 필요') }),
};

describe('로그인 화면 (S-01)', () => {
  it('세션이 없으면 /login?next=로 보낸다', async () => {
    renderApp('/t/SHOP-1', anon);
    expect(await screen.findByRole('heading', { name: '로그인' })).toBeInTheDocument();
  });

  it('암호 → TOTP → 앱으로 이동하고 CSRF 토큰을 쓴다', async () => {
    const user = userEvent.setup();
    let verified = false;
    const { calls, client } = renderApp('/login?next=%2Finbox', {
      'GET /session': () =>
        verified ? { body: SESSION } : { status: 401, body: errorBody('unauthenticated', 'x') },
      'POST /auth/login': (c) => {
        expect(c.body).toEqual({ username: 'admin', password: 'pw' });
        return { body: { next: 'totp', challengeToken: 'ch1', expiresAt: 1 } };
      },
      'POST /auth/totp/verify': (c) => {
        expect(c.body).toEqual({ challengeToken: 'ch1', code: '123456' });
        verified = true;
        return { body: { user: SESSION.user, csrfToken: 'csrf-2', recoveryCodes: null } };
      },
    });
    await user.type(await screen.findByLabelText('사용자'), 'admin');
    await user.type(screen.getByLabelText('암호'), 'pw');
    await user.click(screen.getByRole('button', { name: '로그인' }));
    await user.type(await screen.findByLabelText('인증 코드'), '123456');
    await user.click(screen.getByRole('button', { name: '확인' }));
    expect(await screen.findByRole('heading', { name: '내 응답 대기' })).toBeInTheDocument();
    expect(client.csrfToken).toBe('csrf-2');
    expect(calls.some((c) => c.path === '/auth/totp/verify')).toBe(true);
  });

  it('실패 문구는 원인과 관계없이 같다', async () => {
    const user = userEvent.setup();
    renderApp('/login', {
      ...anon,
      'POST /auth/login': () => ({ status: 401, body: errorBody('login_failed', '계정 없음') }),
    });
    await user.type(await screen.findByLabelText('사용자'), 'x');
    await user.type(screen.getByLabelText('암호'), 'y');
    await user.click(screen.getByRole('button', { name: '로그인' }));
    expect(await screen.findByText('로그인할 수 없습니다.')).toHaveAttribute('role', 'alert');
    expect(screen.queryByText('계정 없음')).toBeNull();
  });

  it('차단되면 차단 문구를 보여 준다', async () => {
    const user = userEvent.setup();
    renderApp('/login', {
      ...anon,
      'POST /auth/login': () => ({ status: 429, body: errorBody('login_blocked', 'x') }),
    });
    await user.type(await screen.findByLabelText('사용자'), 'x');
    await user.type(screen.getByLabelText('암호'), 'y');
    await user.click(screen.getByRole('button', { name: '로그인' }));
    expect(await screen.findByText(/차단/)).toHaveAttribute('role', 'alert');
  });

  it('계정이 없으면 생성 명령을 안내한다', async () => {
    renderApp('/login', {
      'GET /session': () => ({ status: 503, body: errorBody('setup_required', 'x') }),
    });
    expect(await screen.findByText('devserver admin create')).toBeInTheDocument();
  });

  it('최초 등록: QR·비밀 문자 → 복구 코드를 확인해야 앱으로 간다', async () => {
    const user = userEvent.setup();
    let verified = false;
    renderApp('/login', {
      'GET /session': () =>
        verified ? { body: SESSION } : { status: 401, body: errorBody('unauthenticated', 'x') },
      'POST /auth/login': () => ({
        body: { next: 'totp_enroll', challengeToken: 'ch', expiresAt: 1 },
      }),
      'POST /auth/totp/enroll': () => ({
        body: {
          secret: 'JBSWY3DPEHPK3PXP',
          otpauthUri: 'otpauth://totp/devserver:admin?secret=JBSWY3DPEHPK3PXP',
        },
      }),
      'POST /auth/totp/verify': () => {
        verified = true;
        return {
          body: { user: SESSION.user, csrfToken: 'c', recoveryCodes: ['aaaa-1111', 'bbbb-2222'] },
        };
      },
    });
    await user.type(await screen.findByLabelText('사용자'), 'admin');
    await user.type(screen.getByLabelText('암호'), 'pw');
    await user.click(screen.getByRole('button', { name: '로그인' }));
    expect(await screen.findByText('JBSWY3DPEHPK3PXP')).toBeInTheDocument();
    expect(screen.getByRole('img', { name: '2단계 인증 등록 QR 코드' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: '인증 앱에서 열기' })).toHaveAttribute(
      'href',
      expect.stringMatching(/^otpauth:\/\//),
    );
    await user.type(screen.getByLabelText('인증 코드'), '123456');
    await user.click(screen.getByRole('button', { name: '확인' }));

    expect(await screen.findByText('aaaa-1111')).toBeInTheDocument();
    const go = screen.getByRole('button', { name: '앱으로 이동' });
    expect(go).toBeDisabled();
    await user.click(screen.getByRole('checkbox', { name: '저장했습니다' }));
    await user.click(go);
    await waitFor(() =>
      expect(screen.getByRole('heading', { name: '대시보드 · 전체' })).toBeInTheDocument(),
    );
  });

  it('복구 코드로도 확인할 수 있다', async () => {
    const user = userEvent.setup();
    let verified = false;
    renderApp('/login', {
      'GET /session': () =>
        verified ? { body: SESSION } : { status: 401, body: errorBody('unauthenticated', 'x') },
      'POST /auth/login': () => ({ body: { next: 'totp', challengeToken: 'ch', expiresAt: 1 } }),
      'POST /auth/totp/verify': (c) => {
        expect(c.body).toEqual({ challengeToken: 'ch', recoveryCode: 'rec-1' });
        verified = true;
        return { body: { user: SESSION.user, csrfToken: 'c', recoveryCodes: null } };
      },
    });
    await user.type(await screen.findByLabelText('사용자'), 'admin');
    await user.type(screen.getByLabelText('암호'), 'pw');
    await user.click(screen.getByRole('button', { name: '로그인' }));
    await user.click(await screen.findByRole('button', { name: '복구 코드 사용' }));
    await user.type(screen.getByLabelText('복구 코드'), 'rec-1');
    await user.click(screen.getByRole('button', { name: '확인' }));
    expect(await screen.findByRole('heading', { name: '대시보드 · 전체' })).toBeInTheDocument();
  });

  it('만료된 챌린지는 처음 화면으로 돌아간다', async () => {
    const user = userEvent.setup();
    renderApp('/login', {
      ...anon,
      'POST /auth/login': () => ({ body: { next: 'totp', challengeToken: 'ch', expiresAt: 1 } }),
      'POST /auth/totp/verify': () => ({ status: 401, body: errorBody('challenge_expired', 'x') }),
    });
    await user.type(await screen.findByLabelText('사용자'), 'a');
    await user.type(screen.getByLabelText('암호'), 'b');
    await user.click(screen.getByRole('button', { name: '로그인' }));
    await user.type(await screen.findByLabelText('인증 코드'), '1');
    await user.click(screen.getByRole('button', { name: '확인' }));
    expect(await screen.findByText(/다시 진행/)).toHaveAttribute('role', 'alert');
    expect(screen.getByLabelText('암호')).toBeInTheDocument();
  });

  it('이미 로그인했으면 next로 바로 간다(열린 리다이렉트는 막는다)', async () => {
    renderApp('/login?next=%2F%2Fevil.example');
    expect(await screen.findByRole('heading', { name: '대시보드 · 전체' })).toBeInTheDocument();
  });
});
