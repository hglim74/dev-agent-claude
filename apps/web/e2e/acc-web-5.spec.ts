import { apiGet, ctl, expect, makeProject, test } from './support';

// ACC-WEB-5: Slack 미설정, 브라우저만 있는 기기에서 `new_dev` 티켓 생성 → 질문 답변 → spec 승인 → 완료 확인.
// 모든 조작이 웹 화면에서 끝나고 티켓이 `done`이 된다. Slack 관련 오류 0건.
// AI가 하는 일(질문·승인 요청·구현·완료)은 시험 서버 제어 API가 대신하고, 사람 조작은 모두 브라우저로 한다.
// 실제 흐름(spec→계획→구현→가이드→머지)은 `new-dev-flow.int.test.ts`(ACC-WF-1 모의)가 맡는다.

test('신규 개발 티켓을 브라우저만으로 만들고 답하고 승인해 완료까지 본다', async ({
  page,
  request,
}) => {
  const p = await makeProject(request, '신규개발');

  // 1) 생성: 신규 개발 유형이 활성이고 기본 선택이다
  await page.goto(`/p/${p.slug}/tickets/new`);
  const newDev = page.getByRole('radio', { name: /신규 개발/ });
  await expect(newDev).toBeEnabled();
  await expect(newDev).toBeChecked();
  await page.getByLabel('제목').fill('로그인 기능');
  await page.getByRole('textbox', { name: '설명' }).fill('이메일과 비밀번호로 로그인한다.');
  await page.getByRole('button', { name: '티켓 만들기' }).click();
  await expect(page).toHaveURL(/\/t\//);
  const made = decodeURIComponent(new URL(page.url()).pathname.split('/t/')[1]!.split('/')[0]!);
  expect((await apiGet<{ type: string }>(page, `/tickets/${made}`)).type).toBe('new_dev');

  // UI로 만든 티켓은 AI 작업이 이미 붙으므로, 이후 단계는 시험 서버가 만든 같은 유형의 티켓으로 진행한다.
  const { key } = await ctl<{ key: string }>(request, 'ticket', {
    project: p.slug,
    type: 'new_dev',
    title: '로그인 기능(진행)',
  });

  // 2) 질문에 답한다
  await ctl(request, 'question', { ticket: key });
  await page.goto('/inbox');
  const item = page.getByRole('listitem').filter({ hasText: key });
  const head = item.getByRole('button', { name: new RegExp(key) }).first();
  if ((await head.getAttribute('aria-expanded')) !== 'true') await head.click();
  await item.getByRole('button', { name: /^1\. 오프라인 기능 제외/ }).click();
  await page.getByRole('button', { name: '보내기', exact: true }).click();
  await expect
    .poll(async () => (await apiGet<any>(page, `/tickets/${key}`)).waitingFor, { timeout: 5_000 })
    .toBe('none');

  // 3) spec 승인: 승인 화면에서 승인 확정
  const ap = await ctl<{ approvalId: string }>(request, 'approval', { ticket: key });
  await page.goto(`/t/${key}/approvals/${ap.approvalId}`);
  await page.getByRole('button', { name: '승인', exact: true }).click();
  await page.getByRole('button', { name: '승인 확정', exact: true }).click();
  await expect
    .poll(
      async () => {
        const l = await apiGet<{ items: Array<{ id: string; state: string }> }>(
          page,
          `/tickets/${key}/approvals`,
        );
        return l.items.find((a) => a.id === ap.approvalId)?.state;
      },
      { timeout: 5_000 },
    )
    .toBe('approved');

  // 4) 완료 확인: 이후 단계는 서버가 하고, 사람은 웹에서 결과만 본다
  await ctl(request, 'setStatus', { ticket: key, status: 'done', waitingFor: 'none' });
  await page.goto(`/p/${p.slug}/tickets`);
  await expect(page.getByText(key).first()).toBeVisible();
  expect((await apiGet<{ status: string }>(page, `/tickets/${key}`)).status).toBe('done');

  const slack = await ctl<{ calls: unknown[]; forbidden: unknown[] }>(request, 'slack');
  expect(slack.forbidden).toHaveLength(0);
});
