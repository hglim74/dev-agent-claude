import { apiGet, ctl, expect, makeProject, test } from './support';

// ACC-PRJ-2: 프로젝트가 목록에 있고 → 이름 변경 → 삭제(기본 선택: 서버 등록만) 하면 목록에서 사라지고
// 폴더는 남는다. (생성 화면의 6단계 온보딩은 gh·claude가 필요해 ACC-PRJ-3과 함께 사람이 시험한다.)

test('이름 변경 뒤 삭제하면 목록에서 사라지고 폴더는 남는다', async ({ page, request }) => {
  const p = await makeProject(request, '삭제대상');
  await page.goto('/projects');
  await expect(page.getByRole('link', { name: '삭제대상' })).toBeVisible();

  const cur = await apiGet<{ folderPath: string }>(page, `/projects/${p.slug}`);
  await page.goto(`/p/${p.slug}/settings`);
  await page.getByLabel('이름', { exact: true }).fill('새 이름');
  await page.getByRole('button', { name: '프로젝트 정보 저장' }).click();
  await expect(page.getByText('저장했습니다')).toBeVisible();
  await page.goto('/projects');
  await expect(page.getByRole('link', { name: '새 이름' })).toBeVisible();

  const folder = cur.folderPath as string;
  await page
    .getByRole('group', { name: /새 이름/ })
    .getByRole('button', { name: '삭제' })
    .click();
  const dlg = page.getByRole('alertdialog');
  await dlg.getByLabel(/slug/).fill(p.slug);
  await dlg.getByRole('button', { name: '삭제', exact: true }).click();
  await expect(page.getByText('삭제 결과')).toBeVisible();
  await page.getByRole('button', { name: /닫기/ }).first().click();
  await expect(page.getByRole('link', { name: '새 이름' })).toBeHidden();
  expect((await ctl<{ exists: boolean }>(request, 'exists', { path: folder })).exists).toBe(true);
  const list = await apiGet<{ items: Array<{ slug: string }> }>(page, '/projects');
  expect(list.items.some((i) => i.slug === p.slug)).toBe(false);
});
