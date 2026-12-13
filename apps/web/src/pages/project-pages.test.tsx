// @vitest-environment jsdom
import '../test/dom';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import type { ProjectFull, SettingItem, WizardStep, WizardView } from '../api/types';
import { errorBody } from '../test/fake-api';
import { renderApp } from '../test/render';
import { buildPatch, fieldErrorsFrom, itemsForTab, parseRaw, PROJECT_TABS } from './settings-model';
import {
  effectiveItems,
  firstIncompleteKey,
  suggestPrefix,
  suggestSlug,
  treeLines,
  validateBasic,
} from './wizard-model';

const project = (over: Partial<ProjectFull> = {}): ProjectFull => ({
  id: 'p1',
  slug: 'shop',
  ticketPrefix: 'SHOP',
  name: 'shop-app',
  description: '',
  stack: 'flutter',
  folderPath: '/home/u/project/shop',
  status: 'active',
  createdVia: 'onboarding',
  isSystem: false,
  originUrl: null,
  githubOwner: 'acme',
  githubRepo: 'shop',
  remoteConnected: true,
  openTicketCount: 3,
  waitingCount: 1,
  lastActivityAt: Date.now() - 3600_000,
  checkResult: null,
  checkedAt: null,
  archivedAt: null,
  createdAt: 1,
  updatedAt: 2,
  etag: '"2"',
  ...over,
});

const item = (over: Partial<SettingItem> = {}): SettingItem => ({
  key: 'verifyCommand',
  value: 'flutter analyze',
  source: 'project',
  inheritedValue: '',
  overridable: true,
  applies: 'A1',
  requiresReauth: false,
  locked: false,
  ...over,
});

const step = (
  stepKey: string,
  state: WizardStep['state'],
  extra: Partial<WizardStep> = {},
): WizardStep => ({
  stepKey,
  state,
  input: null,
  result: null,
  error: null,
  updatedAt: 1,
  ...extra,
});

describe('설정 모델(순수 함수)', () => {
  it('바뀐 키만 set에 담고, 상속은 이 계층에 값이 있을 때만 unset에 담는다', () => {
    const items = [
      item(),
      item({ key: 'maxRetries', value: 2, source: 'default' }),
      item({ key: 'testCommand', value: 'flutter test', source: 'project' }),
      item({ key: 'buildCommand', value: '', source: 'default' }),
    ];
    const r = buildPatch('project', items, {
      verifyCommand: { raw: 'dart analyze' },
      maxRetries: { raw: '2' }, // 같은 값
      testCommand: { inherit: true },
      buildCommand: { inherit: true }, // 이 계층 값 없음
    });
    expect(r.set).toEqual({ verifyCommand: 'dart analyze' });
    expect(r.unset).toEqual(['testCommand']);
    expect(r.changes.map((c) => c.key)).toEqual(['verifyCommand', 'testCommand']);
  });

  it('숫자·목록·null을 입력 종류에 맞게 바꾸고 잘못된 숫자는 오류로 둔다', () => {
    const items = [
      item({ key: 'maxRetries', value: 2, source: 'default' }),
      item({ key: 'allowedTools', value: ['Bash'], source: 'global' }),
      item({ key: 'model', value: null, source: 'default' }),
    ];
    const r = buildPatch('global', items, {
      maxRetries: { raw: 'abc' },
      allowedTools: { raw: 'Bash\n Read \n\n' },
      model: { raw: 'opus' },
    });
    expect(r.errors.maxRetries).toBeTruthy();
    expect(r.set).toEqual({ allowedTools: ['Bash', 'Read'], model: 'opus' });
    expect(parseRaw({ kind: 'text', nullable: true }, '')).toEqual({ ok: true, value: null });
    expect(parseRaw({ kind: 'int' }, '1.5').ok).toBe(false);
  });

  it('서버 오류 경로의 set. 접두를 떼어 항목별 오류로 만든다', () => {
    expect(fieldErrorsFrom([{ path: 'set.maxRetries', message: '범위' }])).toEqual({
      maxRetries: '범위',
    });
  });

  it('탭은 응답에 있는 키만, 정해진 순서로 보여 준다', () => {
    const tab = PROJECT_TABS.find((t) => t.id === 'commands')!;
    const list = itemsForTab(tab, [
      item({ key: 'testCommand' }),
      item({ key: 'setupCommand' }),
      item({ key: 'model' }),
    ]);
    expect(list.map((i) => i.key)).toEqual(['setupCommand', 'testCommand']);
  });
});

describe('마법사 모델(순수 함수)', () => {
  it('이름에서 slug·접두어를 제안하고 형식을 검증한다', () => {
    expect(suggestSlug('Shop App!')).toBe('shop-app');
    expect(suggestPrefix('shop-app')).toBe('SHOPAP');
    expect(suggestSlug('가')).toBe('');
    const e = validateBasic({ name: '', slug: 'A', stack: '', ticketPrefix: 'x' });
    expect(Object.keys(e).sort()).toEqual(['name', 'slug', 'stack', 'ticketPrefix']);
  });

  it('첫 미완료 단계를 열고, git이 없으면 git init을 강제한다', () => {
    expect(
      firstIncompleteKey([
        step('basic', 'done'),
        step('folder', 'done'),
        step('claude_init', 'failed'),
      ]),
    ).toBe('claude_init');
    expect(firstIncompleteKey([step('a', 'done'), step('b', 'skipped')])).toBe('b');
    expect(effectiveItems(['gitignore'], true)).toEqual(['gitignore', 'git_init']);
    expect(treeLines(['a/b.md', 'a/c/d.md', 'e'])).toEqual([
      'a/',
      '  b.md',
      '  c/',
      '    d.md',
      'e',
    ]);
  });
});

describe('프로젝트 목록 (S-10)', () => {
  const list = {
    'GET /projects': () => ({
      body: {
        items: [
          project(),
          project({ id: 'p0', slug: 'devserver', name: '기본', isSystem: true, status: 'setup' }),
          project({ id: 'p2', slug: 'old', name: 'old-app', status: 'setup' }),
        ],
      },
    }),
  };

  it('기본 프로젝트에는 삭제·보관·마법사 계속을 그리지 않고 점검 안내를 보여 준다', async () => {
    renderApp('/projects', list);
    const row = (await screen.findByText('기본')).closest('tr')!;
    expect(within(row).getByText('기본 프로젝트')).toBeTruthy();
    expect(within(row).queryByRole('button', { name: '삭제' })).toBeNull();
    expect(within(row).queryByRole('button', { name: '보관' })).toBeNull();
    expect(within(row).queryByText('마법사 계속')).toBeNull();
    expect(within(row).getByRole('button', { name: '다시 점검' })).toBeTruthy();
    expect(within(row).getByText(/SYSTEM_REPO_PATH/)).toBeTruthy();
    const old = within(screen.getByRole('table')).getByText('old-app').closest('tr')!;
    expect(within(old).getByRole('link', { name: '마법사 계속' }).getAttribute('href')).toBe(
      '/projects/old/setup',
    );
  });

  it('삭제는 slug를 다시 입력해야 활성화되고 결과를 대상별로 보여 준다', async () => {
    const user = userEvent.setup();
    const { calls } = renderApp('/projects', {
      ...list,
      'GET /projects/shop/deletion-preview': () => ({
        body: {
          folderPath: '/home/u/project/shop',
          repo: 'acme/shop',
          uncommittedCount: 2,
          unpushedCommitCount: 1,
          unmergedBranchCount: 0,
          canDeleteFolder: true,
          folderBlockReason: null,
          canDeleteRepo: false,
          repoBlockReason: '원격 저장소 삭제 권한이 없습니다',
        },
      }),
      'POST /projects/shop/delete': () => ({
        body: {
          results: [
            { target: 'registration', ok: true, message: '등록을 지웠습니다', manualUrl: null },
            {
              target: 'folder',
              ok: false,
              message: '폴더 삭제 실패',
              manualUrl: 'https://x.test/del',
            },
          ],
        },
      }),
    });
    const row = (await screen.findByText('shop-app')).closest('tr')!;
    await user.click(within(row).getByRole('button', { name: '삭제' }));
    const dialog = await screen.findByRole('alertdialog');
    const confirm = within(dialog).getByRole('button', { name: '삭제' });
    expect((confirm as HTMLButtonElement).disabled).toBe(true);
    expect(within(dialog).getByText(/미커밋 파일 2개/)).toBeTruthy();
    expect(within(dialog).getByText('원격 저장소 삭제 권한이 없습니다')).toBeTruthy();
    await user.click(within(dialog).getByRole('checkbox', { name: /폴더 삭제/ }));
    await user.type(within(dialog).getByLabelText(/slug/), 'shop');
    expect((confirm as HTMLButtonElement).disabled).toBe(false);
    await user.click(confirm);
    await screen.findByText('폴더 삭제 실패');
    expect(calls.find((c) => c.path === '/projects/shop/delete')?.body).toEqual({
      confirmSlug: 'shop',
      deleteFolder: true,
      deleteRepo: false,
    });
    expect(screen.getByRole('link', { name: '수동 삭제 열기' }).getAttribute('href')).toBe(
      'https://x.test/del',
    );
  });
});

describe('프로젝트 설정 (S-13)', () => {
  const settings = (items: SettingItem[], etag = '"s1"') => ({
    'GET /projects/shop': () => ({ body: project() }),
    'GET /projects/shop/settings': () => ({ body: { items }, headers: { ETag: etag } }),
  });

  it('출처 배지와 상속 값을 보여 주고 저장 시 ETag를 If-Match로 보낸다', async () => {
    const user = userEvent.setup();
    const { calls } = renderApp('/p/shop/settings?tab=commands', {
      ...settings([
        item(),
        item({ key: 'testCommand', value: '', source: 'default', inheritedValue: '' }),
      ]),
      'PATCH /projects/shop/settings': () => ({ body: { items: [] } }),
    });
    const input = await screen.findByLabelText('verifyCommand');
    expect(screen.getAllByText('프로젝트').length).toBeGreaterThan(0);
    expect(screen.getAllByText('기본값').length).toBeGreaterThan(0);
    expect(screen.getByRole('button', { name: '저장' })).toHaveProperty('disabled', true);
    await user.clear(input);
    await user.type(input, 'dart analyze');
    await user.click(screen.getByRole('button', { name: '저장' }));
    await waitFor(() => expect(calls.some((c) => c.method === 'PATCH')).toBe(true));
    const patch = calls.find((c) => c.method === 'PATCH')!;
    expect(patch.headers['If-Match']).toBe('"s1"');
    expect(patch.body).toEqual({ set: { verifyCommand: 'dart analyze' }, unset: [] });
  });

  it('재인증 키는 자물쇠와 전후 값 확인 창을 거치고 재인증 뒤 자동 저장하지 않는다', async () => {
    const user = userEvent.setup();
    let patches = 0;
    const { calls } = renderApp('/p/shop/settings?tab=commands', {
      ...settings([item({ requiresReauth: true })]),
      'PATCH /projects/shop/settings': () => {
        patches++;
        return patches === 1
          ? { status: 403, body: errorBody('reauth_required', '재인증이 필요합니다') }
          : { body: { items: [] } };
      },
      'POST /auth/reauth': () => ({ body: { reauthUntil: Date.now() + 60_000 } }),
    });
    const input = await screen.findByLabelText('verifyCommand');
    expect(screen.getByRole('img', { name: '재인증이 필요한 항목' })).toBeTruthy();
    await user.clear(input);
    await user.type(input, 'dart analyze');
    await user.click(screen.getByRole('button', { name: '저장' }));
    const confirm = await screen.findByRole('dialog', { name: '변경 확인' });
    expect(within(confirm).getByText('flutter analyze')).toBeTruthy();
    expect(within(confirm).getByText('dart analyze')).toBeTruthy();
    await user.click(within(confirm).getByRole('button', { name: '저장' }));
    const reauth = await screen.findByRole('dialog', { name: /재인증/ });
    await user.type(within(reauth).getByLabelText(/암호|비밀번호/), 'pw');
    await user.type(within(reauth).getByLabelText(/코드/), '123456');
    await user.click(within(reauth).getByRole('button', { name: /확인|재인증/ }));
    await screen.findByRole('dialog', { name: '변경 확인' });
    expect(calls.filter((c) => c.method === 'PATCH')).toHaveLength(1);
  });

  it('저장하지 못하면 전체 미저장 안내와 항목별 오류를 보여 준다', async () => {
    const user = userEvent.setup();
    renderApp('/p/shop/settings?tab=ai', {
      ...settings([item({ key: 'maxRetries', value: 2, source: 'default' })]),
      'PATCH /projects/shop/settings': () => ({
        status: 400,
        body: errorBody('validation_failed', '검증 실패', {
          details: [{ path: 'set.maxRetries', message: '0~10 사이여야 합니다' }],
        }),
      }),
    });
    const input = await screen.findByLabelText('maxRetries');
    await user.clear(input);
    await user.type(input, '99');
    await user.click(screen.getByRole('button', { name: '저장' }));
    expect(await screen.findByText('0~10 사이여야 합니다')).toBeTruthy();
    expect(screen.getByText('저장하지 않았습니다. 아래 항목을 확인하세요.')).toBeTruthy();
    expect((input as HTMLInputElement).value).toBe('99');
  });

  it('412가 오면 자동 재전송 없이 충돌 안내를 보여 주고 입력을 지우지 않는다', async () => {
    const user = userEvent.setup();
    const { calls } = renderApp('/p/shop/settings?tab=commands', {
      ...settings([item()]),
      'PATCH /projects/shop/settings': () => ({
        status: 412,
        body: errorBody('version_conflict', '다른 곳에서 먼저 수정되었습니다', {
          current: { etag: 's2' },
        }),
      }),
    });
    const input = await screen.findByLabelText('verifyCommand');
    await user.clear(input);
    await user.type(input, 'x');
    await user.click(screen.getByRole('button', { name: '저장' }));
    await screen.findByText(/다른 곳에서 변경/);
    expect(calls.filter((c) => c.method === 'PATCH')).toHaveLength(1);
    expect((input as HTMLInputElement).value).toBe('x');
  });

  it('기본 프로젝트는 위험 구역 탭을 숨기고 고정 값은 읽기 전용이다', async () => {
    renderApp('/p/devserver/settings?tab=commands', {
      'GET /projects/devserver': () => ({ body: project({ slug: 'devserver', isSystem: true }) }),
      'GET /projects/devserver/settings': () => ({
        body: { items: [item({ locked: true })] },
        headers: { ETag: '"s"' },
      }),
    });
    const input = (await screen.findByLabelText('verifyCommand')) as HTMLInputElement;
    expect(input.disabled).toBe(true);
    expect(screen.getByText('기본 프로젝트 고정 값')).toBeTruthy();
    expect(screen.queryByRole('tab', { name: '위험 구역' })).toBeNull();
  });
});

describe('전역 설정 (S-22)', () => {
  it('자원 탭은 3묶음과 대소 관계를 보여 준다', async () => {
    renderApp('/settings?tab=resources', {
      'GET /settings': () => ({
        body: {
          items: [
            item({ key: 'resources.memory.pauseGiB', value: 1, source: 'default' }),
            item({ key: 'resources.load.pause', value: 4, source: 'default' }),
            item({ key: 'resources.disk.pauseGb', value: 5, source: 'default' }),
          ],
        },
        headers: { ETag: '"g"' },
      }),
    });
    expect(await screen.findByText('메모리: 비상 < 정지 < 배정 < 재개')).toBeTruthy();
    expect(screen.getByText('부하: 재개 < 배정 < 정지')).toBeTruthy();
    expect(screen.getByLabelText('resources.disk.pauseGb')).toBeTruthy();
  });
});

describe('온보딩 (S-11)', () => {
  it('기본 정보를 보내면 설정 마법사로 이동한다', async () => {
    const user = userEvent.setup();
    const { calls } = renderApp('/projects/new', {
      'POST /onboarding': () => ({
        status: 201,
        body: {
          project: project({ slug: 'shop-app' }),
          setupTicket: { id: 't', key: 'SHOP-1' },
          steps: [],
        },
      }),
      'GET /projects/shop-app/wizard': () => ({
        body: {
          mode: 'onboarding',
          steps: [step('basic', 'done'), step('folder', 'pending')],
          toolWarnings: [],
          setupTicketId: 't',
        } satisfies WizardView,
      }),
      'GET /projects/shop-app/wizard/preview': () => ({
        body: {
          files: [{ path: 'spec/README.md', action: 'create', content: '#' }],
          commitFiles: [],
          warnings: [],
        },
      }),
    });
    await user.type(await screen.findByLabelText(/이름/), 'Shop App');
    expect((screen.getByLabelText(/^slug/) as HTMLInputElement).value).toBe('shop-app');
    await user.selectOptions(screen.getByLabelText(/스택/), 'flutter');
    await user.click(screen.getByRole('button', { name: '시작' }));
    await screen.findByText(/spec\//);
    expect(calls.find((c) => c.path === '/onboarding')?.body).toMatchObject({
      name: 'Shop App',
      slug: 'shop-app',
      stack: 'flutter',
      ticketPrefix: 'SHOPAP',
    });
    expect(calls.find((c) => c.path === '/onboarding')?.headers['Idempotency-Key']).toBeTruthy();
  });

  it('첫 미완료 단계를 열고 실패 원인을 입력 위에 보여 주며 입력값을 유지한다', async () => {
    const user = userEvent.setup();
    const { calls } = renderApp('/projects/shop/setup', {
      'GET /projects/shop/wizard': () => ({
        body: {
          mode: 'onboarding',
          steps: [
            step('basic', 'done'),
            step('folder', 'done'),
            step('claude_init', 'failed', {
              error: 'claude 실행에 실패했습니다',
              input: { productDescription: '쇼핑몰 앱을 만든다. 상품 목록과 장바구니를 제공한다.' },
            }),
            step('github', 'pending'),
          ],
          toolWarnings: [
            'GitHub 인증이 필요합니다. 호스트에서 `gh auth login`을 실행하세요(4단계).',
          ],
          setupTicketId: 'tk1',
        } satisfies WizardView,
      }),
      'POST /projects/shop/wizard/steps/claude_init/run': () => ({
        status: 202,
        body: step('claude_init', 'running'),
      }),
    });
    expect(await screen.findByText('claude 실행에 실패했습니다')).toBeTruthy();
    expect(screen.getByText(/gh auth login/)).toBeTruthy();
    const desc = screen.getByLabelText(/만들 제품 설명/) as HTMLTextAreaElement;
    expect(desc.value).toContain('쇼핑몰 앱');
    await user.click(screen.getByRole('button', { name: '재시도' }));
    await waitFor(() => expect(calls.some((c) => c.path.endsWith('/claude_init/run'))).toBe(true));
    expect(calls.find((c) => c.path.endsWith('/claude_init/run'))?.body).toEqual({
      input: { productDescription: desc.value },
    });
  });

  it('제품 설명이 20자 미만이면 보내지 않는다', async () => {
    const user = userEvent.setup();
    const { calls } = renderApp('/projects/shop/setup', {
      'GET /projects/shop/wizard': () => ({
        body: {
          mode: 'onboarding',
          steps: [step('basic', 'done'), step('folder', 'done'), step('claude_init', 'pending')],
          toolWarnings: [],
          setupTicketId: null,
        } satisfies WizardView,
      }),
    });
    await user.type(await screen.findByLabelText(/만들 제품 설명/), '짧다');
    await user.click(screen.getByRole('button', { name: '실행' }));
    expect(await screen.findByText('제품 설명은 20자 이상이어야 합니다.')).toBeTruthy();
    expect(calls.some((c) => c.path.endsWith('/run'))).toBe(false);
  });

  it('취소 확인 창은 되돌릴 항목·남는 항목을 보이고 저장소 삭제 때 재인증을 거친다', async () => {
    const user = userEvent.setup();
    let n = 0;
    renderApp('/projects/shop/setup', {
      'GET /projects/shop/wizard': () => ({
        body: {
          mode: 'onboarding',
          steps: [step('basic', 'done'), step('folder', 'pending')],
          toolWarnings: [],
          setupTicketId: null,
        } satisfies WizardView,
      }),
      'GET /projects/shop/wizard/preview': () => ({
        body: { files: [], commitFiles: [], warnings: [] },
      }),
      'GET /projects/shop/wizard/cancel-preview': () => ({
        body: {
          artifacts: [
            {
              kind: 'dir',
              ref: '/home/u/project/shop',
              willRevert: true,
              reason: '직접 만들었습니다.',
            },
            {
              kind: 'github_repo',
              ref: 'acme/shop',
              willRevert: false,
              reason: '자동 삭제하지 않습니다',
            },
          ],
        },
      }),
      'POST /projects/shop/wizard/cancel': () => {
        n++;
        return n === 1
          ? { status: 403, body: errorBody('reauth_required', '재인증이 필요합니다') }
          : { body: { results: [] } };
      },
    });
    await user.click(await screen.findByRole('button', { name: '마법사 취소' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(await within(dialog).findByText('되돌림')).toBeTruthy();
    expect(within(dialog).getByText('남김')).toBeTruthy();
    const del = within(dialog).getByRole('checkbox', { name: /저장소도 삭제/ }) as HTMLInputElement;
    expect(del.checked).toBe(false);
    await user.click(del);
    await user.click(within(dialog).getByRole('button', { name: '취소하기' }));
    expect(await screen.findByRole('dialog', { name: /재인증/ })).toBeTruthy();
  });
});

describe('import (S-12)', () => {
  it('감지값에 "감지됨"을 붙이고 등록하면 보완 단계로 간다', async () => {
    const user = userEvent.setup();
    const { calls } = renderApp('/projects/import', {
      'GET /system/directories': () => ({
        body: {
          path: '/home/u/project',
          parent: '/home/u',
          entries: [
            {
              name: 'shop-app',
              path: '/home/u/project/shop-app',
              isGitRepo: true,
              registeredProjectId: null,
            },
          ],
        },
      }),
      'POST /import/detect': () => ({
        body: {
          path: '/home/u/project/shop-app',
          detected: {
            git: { isRepo: true, hasCommit: true, toplevel: '/home/u/project/shop-app' },
            originUrl: null,
            github: null,
            defaultBranch: 'main',
            workingState: {
              uncommittedCount: 3,
              currentBranch: 'main',
              branches: ['main'],
              worktrees: [],
            },
            stack: 'flutter',
            commands: { verifyCommand: 'flutter analyze' },
            appId: null,
            version: null,
            claudeMd: null,
            spec: { docCount: 12, planDone: 0, planOpen: 0 },
            plan: { done: 4, open: 5 },
            decisions: null,
            tasks: { open: 2, inProgress: 0, close: 0 },
            runningScripts: null,
          },
          errors: [],
          suggested: { name: 'shop-app', slug: 'shop-app', ticketPrefix: 'SHOP' },
        },
      }),
      'POST /import': () => ({
        status: 201,
        body: {
          project: project({ slug: 'shop-app', status: 'setup' }),
          setupTicket: { id: 't', key: 'SHOP-1' },
          steps: [],
        },
      }),
      'GET /projects/shop-app/wizard': () => ({
        body: {
          mode: 'import',
          steps: [
            step('select', 'done'),
            step('detect', 'done'),
            step('confirm', 'done'),
            step('supplement', 'pending'),
          ],
          toolWarnings: [],
          setupTicketId: 't',
          supplement: { result: null },
        } satisfies WizardView,
      }),
      'GET /projects/shop-app': () => ({
        body: project({
          slug: 'shop-app',
          checkResult: {
            folderExists: true,
            isGitRepo: false,
            defaultBranch: null,
            origin: null,
            uncommittedCount: 0,
            scriptLocked: false,
            ok: true,
            warnings: [],
          },
        }),
      }),
    });
    await user.click(await screen.findByRole('button', { name: /shop-app/ }));
    await user.click(screen.getByRole('button', { name: '감지' }));
    expect(await screen.findByText('spec 12개')).toBeTruthy();
    expect(screen.getByText('plan.md 4/9')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: '다음' }));
    expect(await screen.findAllByText('감지됨')).not.toHaveLength(0);
    await user.click(screen.getByRole('button', { name: '등록' }));
    expect(await screen.findByText('아직 폴더에 아무것도 쓰지 않았습니다.')).toBeTruthy();
    expect(calls.find((c) => c.path === '/import')?.body).toMatchObject({
      path: '/home/u/project/shop-app',
      stack: 'flutter',
      defaultBranch: 'main',
      set: { verifyCommand: 'flutter analyze' },
    });
    // git이 없으면 git init은 해제할 수 없다.
    const gitInit = await screen.findByRole('checkbox', { name: /git init/ });
    await waitFor(() => expect((gitInit as HTMLInputElement).disabled).toBe(true));
    expect((gitInit as HTMLInputElement).checked).toBe(true);
  });
});
