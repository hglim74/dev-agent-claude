import { apiGet, ctl, expect, makeProject, test } from './support';

// ACC-REL-3: Google Play에 앱이 없으면(최초 출시) 수동 단계 가이드를 화면에 보여 주고,
// 열린 항목을 모두 확인해야 "완료 알림"으로 배포 단계(deploying)에 돌아간다.
// 가이드를 만드는 서버 쪽 흐름(모의 Play)은 `release-manage.int.test.ts`가 맡고, 이 시험은 사람 조작(화면)을 본다.

test('앱 미등록이면 수동 단계 가이드가 보이고 완료 알림으로 재개한다', async ({
  page,
  request,
}) => {
  const p = await makeProject(request, '수동단계');
  const { key } = await ctl<{ key: string }>(request, 'releaseManual', { project: p.slug });

  await page.goto(`/t/${key}/release`);
  await expect(page.getByRole('heading', { name: /릴리즈 1\.2\.0/ })).toBeVisible();
  await expect(page.getByRole('heading', { name: '수동 단계' })).toBeVisible();
  for (const id of ['G-APP', 'G-LISTING', 'G-FORMS']) {
    await expect(page.getByText(`[수동 단계 ${id}]`)).toBeVisible();
  }
  // 안내의 콘솔 링크는 새 탭으로 연다
  await expect(page.getByRole('link', { name: /Play Console 열기/ })).toHaveAttribute(
    'target',
    '_blank',
  );

  const done = page.getByRole('button', { name: '완료 알림' });
  await expect(done).toBeDisabled();
  await page.getByRole('checkbox', { name: 'G-APP 항목을 마쳤습니다' }).check();
  await page.getByRole('checkbox', { name: 'G-LISTING 항목을 마쳤습니다' }).check();
  await expect(done).toBeDisabled(); // 열린 항목 전체를 확인해야 한다
  await page.getByRole('checkbox', { name: 'G-FORMS 항목을 마쳤습니다' }).check();
  await expect(done).toBeEnabled();
  await page.getByLabel('확인 메모(선택)').fill('콘솔에서 앱 등록을 마쳤습니다');
  await done.click();

  await expect
    .poll(async () => (await apiGet<{ status: string }>(page, `/tickets/${key}`)).status, {
      timeout: 5_000,
    })
    .toBe('deploying');
  const rel = await apiGet<{ manualSteps: { completedAt: number | null }[] }>(
    page,
    `/tickets/${key}/release`,
  );
  expect(rel.manualSteps.every((s) => s.completedAt !== null)).toBe(true);
});
