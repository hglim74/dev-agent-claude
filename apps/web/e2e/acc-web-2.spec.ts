import { apiGet, ctl, expect, expectNoHorizontalScroll, makeProject, test } from './support';

// ACC-WEB-2(M1 해당분)·UT-1·2: 현재 폭(360·768·1200)에서 티켓 생성 → 질문 답변이 가로 스크롤 없이 끝난다.
// 승인은 spec 승인 화면(M2)에서 시험한다.

test('티켓 생성과 질문 답변이 가로 스크롤 없이 완료된다', async ({
  page,
  request,
  consoleErrors,
}) => {
  const p = await makeProject(request, '폭');
  await page.goto(`/p/${p.slug}/tickets/new`);
  await page.getByLabel('제목').fill('폭 시험 티켓');
  await page.getByRole('textbox', { name: '설명' }).fill('설명 본문');
  await expectNoHorizontalScroll(page);
  await page.getByRole('button', { name: '티켓 만들기' }).click();
  await expect(page).toHaveURL(/\/t\//);
  await expectNoHorizontalScroll(page);

  // 질문은 AI 작업이 내므로 시험 서버가 만든 별도 티켓으로 답한다(UI로 만든 티켓은 나중에 작업이 붙는다).
  const q = await ctl<{ key: string }>(request, 'ticket', { project: p.slug, title: '폭 질문' });
  await ctl(request, 'question', { ticket: q.key });
  await page.goto(`/t/${q.key}`);
  await expect(page.getByRole('button', { name: /^1\. 오프라인 기능 제외/ })).toBeVisible();
  await page.getByRole('button', { name: /^1\. 오프라인 기능 제외/ }).click();
  await page.getByRole('button', { name: '보내기', exact: true }).click();
  await expect
    .poll(async () => (await apiGet<any>(page, `/tickets/${q.key}`)).waitingFor)
    .toBe('none');
  await expectNoHorizontalScroll(page);
  expect(consoleErrors).toEqual([]);
});
