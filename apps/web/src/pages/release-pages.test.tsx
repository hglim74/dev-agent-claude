// @vitest-environment jsdom
import '../test/dom';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import type { Release, ReleaseRollout, Ticket } from '../api/types';
import { errorBody } from '../test/fake-api';
import { renderApp } from '../test/render';
import {
  canCompleteManual,
  canPromote,
  higherTracks,
  nextPercents,
  rolloutButtons,
  showRollout,
  stageIndex,
  toFraction,
  toPercent,
  validateCreate,
} from './release-model';

// 13 5.15절·ACC-REL-3: 수동 단계 가이드, 출시 관리(버튼으로만 조절), 승격, 생성 폼.

const msgs = {
  invalidName: '예: 1.2.0',
  needNote: 'ko-KR 노트 필수',
  badPercent: '1~100',
  noteLimit: '1~500자',
  buildConfirm: '확인 필요',
};

const release = (over: Partial<Release> = {}): Release => ({
  ticketId: 't1',
  projectId: 'p1',
  attemptNo: 1,
  deployTarget: 'google_play',
  track: 'production',
  versionName: '1.2.0',
  versionCode: 12,
  requestedUserFraction: 0.1,
  releaseNotes: { 'ko-KR': '노트' },
  tagName: 'v1.2.0',
  tagCommitSha: 'abcdef1234567',
  tagPushedAt: 1,
  artifact: {
    fileName: 'app-release.aab',
    sizeBytes: 24e6,
    sha256: '9b74',
    certSha256: null,
    expired: false,
  },
  deployState: 'verified',
  userFraction: 0.1,
  rolloutStatus: 'inProgress',
  verifiedAt: 1,
  updatedAt: 1,
  manualSteps: [],
  ...over,
});

const ticket = (status: string): Ticket =>
  ({
    id: 't1',
    projectId: 'p1',
    number: 30,
    key: 'SHOP-30',
    type: 'release',
    title: '릴리즈 1.2.0',
    status,
    waitingFor: status === 'manual_step' ? 'action' : 'none',
    holdReason: status === 'manual_step' ? 'manual_step' : null,
    waitingSinceAt: null,
    priority: 'medium',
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
    updatedAt: 1,
    completedAt: null,
    etag: '"1"',
  }) as unknown as Ticket;

const common = (status: string, rel: Release) => ({
  'GET /tickets/SHOP-30/release': () => ({ body: rel }),
  'GET /tickets/SHOP-30': () => ({ body: ticket(status) }),
  'GET /tickets/SHOP-30/approvals': () => ({ body: { items: [] } }),
  'GET /tickets/SHOP-30/comments': () => ({ body: { items: [], nextCursor: null } }),
});

describe('순수 함수', () => {
  it('비율은 화면 %와 API 소수를 오간다', () => {
    expect(toFraction(10)).toBe(0.1);
    expect(toFraction(12.5)).toBe(0.125);
    expect(toPercent(0.25)).toBe(25);
    expect(toPercent(null)).toBeNull();
  });

  it('생성 폼 검증: 버전 형식·ko-KR 노트·production 비율·빌드 파일 확인', () => {
    const base = {
      versionName: '1.2.0',
      versionCode: '12',
      track: 'production',
      percent: '10',
      notes: { 'ko-KR': '노트' },
      needVersionCode: true,
      target: 'google_play' as const,
      buildChanged: true,
      buildConfirmed: true,
    };
    expect(validateCreate(base, msgs)).toEqual({});
    expect(validateCreate({ ...base, versionName: '1.2' }, msgs).versionName).toBe(
      msgs.invalidName,
    );
    expect(validateCreate({ ...base, versionCode: 'x' }, msgs).versionCode).toBeDefined();
    expect(validateCreate({ ...base, percent: '0' }, msgs).percent).toBe(msgs.badPercent);
    expect(validateCreate({ ...base, percent: '101' }, msgs).percent).toBe(msgs.badPercent);
    expect(validateCreate({ ...base, notes: { 'ko-KR': ' ' } }, msgs).notes).toBe(msgs.needNote);
    expect(
      validateCreate({ ...base, notes: { 'ko-KR': 'a', 'en-US': 'x'.repeat(501) } }, msgs).notes,
    ).toBe(msgs.noteLimit);
    expect(validateCreate({ ...base, buildConfirmed: false }, msgs).build).toBe(msgs.buildConfirm);
    // 배포 대상 없음: 트랙·비율·노트·빌드 확인을 보지 않는다
    expect(
      validateCreate(
        { ...base, target: 'none', notes: {}, percent: '', buildConfirmed: false },
        msgs,
      ),
    ).toEqual({});
  });

  it('수동 단계 완료는 열린 항목을 모두 체크해야 활성화한다', () => {
    const step = (id: string, done: boolean) => ({
      id,
      guideId: 'G-APP',
      instructions: '',
      verifyHint: '',
      completedAt: done ? 1 : null,
      completedBy: null,
      createdAt: 1,
    });
    const r = { manualSteps: [step('a', false), step('b', false), step('c', true)] };
    expect(canCompleteManual(r, new Set())).toBe(false);
    expect(canCompleteManual(r, new Set(['a']))).toBe(false);
    expect(canCompleteManual(r, new Set(['a', 'b']))).toBe(true);
    expect(canCompleteManual({ manualSteps: [step('c', true)] }, new Set(['c']))).toBe(false);
  });

  it('출시 관리 버튼: 8.5절 표(축소 없음, 조회 실패면 전부 비활성)', () => {
    expect(rolloutButtons({ status: 'inProgress', userFraction: 0.1 })).toEqual({
      increase: true,
      halt: true,
      resume: false,
      complete: true,
    });
    expect(rolloutButtons({ status: 'inProgress', userFraction: 0.5 }).increase).toBe(false);
    expect(rolloutButtons({ status: 'halted', userFraction: 0.1 })).toEqual({
      increase: false,
      halt: false,
      resume: true,
      complete: true,
    });
    expect(rolloutButtons({ status: 'completed', userFraction: null })).toEqual({
      increase: false,
      halt: false,
      resume: false,
      complete: false,
    });
    expect(rolloutButtons(null)).toEqual({
      increase: false,
      halt: false,
      resume: false,
      complete: false,
    });
    expect(nextPercents(0.1)).toEqual([25, 50]);
    expect(nextPercents(null)).toEqual([10, 25, 50]);
  });

  it('출시 관리·승격 표시 조건과 단계 위치', () => {
    expect(showRollout('done', release())).toBe(true);
    expect(showRollout('done', release({ track: 'internal' }))).toBe(false);
    expect(showRollout('deploying', release())).toBe(false);
    expect(canPromote('done', release({ track: 'internal' }))).toBe(true);
    expect(canPromote('done', release())).toBe(false);
    expect(higherTracks('alpha')).toEqual(['beta', 'production']);
    expect([stageIndex('building'), stageIndex('manual_step'), stageIndex('done')]).toEqual([
      1, 5, 7,
    ]);
  });
});

describe('S-18 릴리즈 상세', () => {
  it('앱 미등록이면 수동 단계 가이드를 보이고 열린 항목을 모두 체크해야 "완료 알림"이 켜진다(ACC-REL-3)', async () => {
    const steps = [
      {
        id: 's1',
        guideId: 'G-APP',
        instructions: '## [수동 단계 G-APP] Play Console에 앱 등록\n### 할 일\n앱 만들기',
        verifyHint: '서버가 edits.insert 성공을 확인합니다.',
        completedAt: null,
        completedBy: null,
        createdAt: 1,
      },
      {
        id: 's2',
        guideId: 'G-LISTING',
        instructions: '## [수동 단계 G-LISTING] 스토어 등록정보 입력',
        verifyHint: '서버가 확인할 수 없음',
        completedAt: null,
        completedBy: null,
        createdAt: 1,
      },
    ];
    const { calls } = renderApp('/t/SHOP-30/release', {
      ...common(
        'manual_step',
        release({ deployState: 'not_started', rolloutStatus: null, manualSteps: steps }),
      ),
      'POST /tickets/SHOP-30/release/manual-steps/complete': () => ({
        status: 202,
        body: { accepted: true },
      }),
    });
    expect(await screen.findByText(/\[수동 단계 G-APP\]/)).toBeInTheDocument();
    expect(screen.getByText(/\[수동 단계 G-LISTING\]/)).toBeInTheDocument();
    const done = screen.getByRole('button', { name: '완료 알림' });
    expect(done).toBeDisabled();
    expect(screen.getByRole('link', { name: /Play Console 열기/ })).toHaveAttribute(
      'target',
      '_blank',
    );
    const user = userEvent.setup();
    await user.click(screen.getByRole('checkbox', { name: 'G-APP 항목을 마쳤습니다' }));
    expect(done).toBeDisabled();
    await user.click(screen.getByRole('checkbox', { name: 'G-LISTING 항목을 마쳤습니다' }));
    expect(done).toBeEnabled();
    await user.type(screen.getByLabelText('확인 메모(선택)'), '앱 등록 끝');
    await user.click(done);
    await waitFor(() =>
      expect(calls.find((c) => c.path.endsWith('/manual-steps/complete'))?.body).toEqual({
        stepIds: ['s1', 's2'],
        note: '앱 등록 끝',
      }),
    );
  });

  it('출시 관리: 현재 값을 조회해 보여 주고 확대는 확인 창을 거쳐 expected 값과 함께 보낸다', async () => {
    const rollout: ReleaseRollout = {
      track: 'production',
      versionCode: 12,
      status: 'inProgress',
      userFraction: 0.1,
      checkedAt: Date.now(),
    };
    const { calls } = renderApp('/t/SHOP-30/release', {
      ...common('done', release()),
      'GET /tickets/SHOP-30/release/rollout': () => ({ body: rollout }),
      'POST /tickets/SHOP-30/release/rollout': () => ({ status: 202, body: { jobId: 'j1' } }),
    });
    expect(await screen.findByText(/현재 단계적 출시 중 10%/)).toBeInTheDocument();
    expect(screen.getByText(/24시간 이상 관찰/)).toBeInTheDocument();
    const user = userEvent.setup();
    const up = screen.getByRole('button', { name: '비율 확대 25%' });
    expect(up).toBeDisabled(); // G-ROLLOUT 확인 전
    await user.click(
      screen.getByRole('checkbox', { name: /비정상 종료율·ANR·리뷰를 확인했습니다/ }),
    );
    expect(screen.getByRole('button', { name: '출시 재개' })).toBeDisabled();
    await user.click(up);
    await user.click(await screen.findByRole('button', { name: '확인' }));
    await waitFor(() => {
      const c = calls.find((x) => x.method === 'POST' && x.path.endsWith('/release/rollout'));
      expect(c?.body).toEqual({
        action: 'increase',
        userFraction: 0.25,
        expected: { status: 'inProgress', userFraction: 0.1 },
      });
    });
  });

  it('Play 조회에 실패하면 출시 조절 버튼을 모두 끈다', async () => {
    renderApp('/t/SHOP-30/release', {
      ...common('done', release()),
      'GET /tickets/SHOP-30/release/rollout': () => ({
        status: 502,
        body: errorBody('remote_unavailable', 'Play 조회 실패'),
      }),
    });
    expect(await screen.findByText(/Play 조회에 실패해/)).toBeInTheDocument();
    for (const name of ['출시 중단', '출시 재개', '전체 출시']) {
      expect(screen.getByRole('button', { name })).toBeDisabled();
    }
  });

  it('완료한 internal 릴리즈는 승격 창에서 상위 트랙만 고르고 승인 요청을 보낸다', async () => {
    const { calls } = renderApp('/t/SHOP-30/release', {
      ...common(
        'done',
        release({ track: 'internal', requestedUserFraction: null, rolloutStatus: 'completed' }),
      ),
      'GET /tickets/SHOP-30/release/rollout': () => ({
        body: {
          track: 'internal',
          versionCode: 12,
          status: 'completed',
          userFraction: null,
          checkedAt: 1,
        },
      }),
      'POST /tickets/SHOP-30/release/promotions': () => ({
        status: 201,
        body: { approval: { id: 'a1' } },
      }),
    });
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: '승격…' }));
    const sel = screen.getByLabelText('대상 트랙');
    expect([...sel.querySelectorAll('option')].map((o) => o.textContent)).toEqual([
      'alpha',
      'beta',
      'production',
    ]);
    await user.selectOptions(sel, 'beta');
    await user.click(screen.getByRole('button', { name: '승격 승인 요청' }));
    await waitFor(() => {
      const c = calls.find((x) => x.path.endsWith('/release/promotions'));
      expect(c?.body).toEqual({ track: 'beta', releaseNotes: { 'ko-KR': '노트' } });
    });
  });
});

describe('S-17 릴리즈 생성', () => {
  const defaults = {
    deployTarget: 'google_play',
    currentVersion: { versionName: '1.1.0', versionCode: 11 },
    versionName: '1.1.1',
    versionCode: 12,
    remoteVersionChecked: false,
    track: 'internal',
    releaseNotes: null,
    buildFiles: { changed: ['android/app/build.gradle.kts'], digest: 'dg1' },
    openReleaseTicketKey: null,
  };

  it('빌드 파일 변경 확인 없이는 시작하지 않고, 확인하면 digest와 함께 생성한다', async () => {
    const { calls } = renderApp('/p/shop/releases/new', {
      'GET /projects/shop/releases/defaults': () => ({ body: defaults }),
      'POST /projects/shop/releases': () => ({
        status: 201,
        body: { ticket: { key: 'SHOP-31' }, release: {} },
      }),
      ...common('open', release({ deployState: 'not_started', rolloutStatus: null })),
    });
    const user = userEvent.setup();
    expect(await screen.findByText(/원격 버전 미확인/)).toBeInTheDocument();
    expect(screen.getByText('android/app/build.gradle.kts')).toBeInTheDocument();
    await user.type(screen.getByLabelText('출시 노트 ko-KR*'), '로그인 잠금');
    await user.click(screen.getByRole('button', { name: '릴리즈 시작' }));
    expect(calls.some((c) => c.method === 'POST')).toBe(false);
    expect(await screen.findByText(/변경된 빌드 파일을 확인해야/)).toBeInTheDocument();
    await user.click(screen.getByRole('checkbox', { name: '변경 내용을 확인했습니다' }));
    await user.click(screen.getByRole('button', { name: '릴리즈 시작' }));
    await waitFor(() => {
      const c = calls.find((x) => x.method === 'POST' && x.path === '/projects/shop/releases');
      expect(c?.body).toEqual({
        versionName: '1.1.1',
        versionCode: 12,
        track: 'internal',
        releaseNotes: { 'ko-KR': '로그인 잠금' },
        buildFilesDigest: 'dg1',
      });
    });
  });

  it('진행 중인 릴리즈가 있으면 만들기 대신 그 티켓 링크를 보여 준다', async () => {
    renderApp('/p/shop/releases/new', {
      'GET /projects/shop/releases/defaults': () => ({
        body: { ...defaults, openReleaseTicketKey: 'SHOP-30' },
      }),
    });
    const link = await screen.findByRole('link', { name: /SHOP-30/ });
    expect(link).toHaveAttribute('href', '/t/SHOP-30/release');
    expect(screen.queryByRole('button', { name: '릴리즈 시작' })).toBeNull();
  });
});
