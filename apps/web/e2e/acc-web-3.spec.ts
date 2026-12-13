import { expect, makeProject, seedTenTickets, test } from './support';

// ACC-WEB-3: 요청 티켓 10건(여러 상태) → 리스트·칸반 전환, 필터, 새로고침. 두 보기가 같은 10건을 보이고,
// 칸반은 7개 열이며, 드래그는 취소 열만 허용한다.

test('리스트와 칸반이 같은 10건을 보여 주고 칸반은 7개 열이다', async ({ page, request }) => {
  const p = await makeProject(request, '웹3');
  const keys = await seedTenTickets(request, p.slug);

  await page.goto(`/p/${p.slug}/tickets`);
  await expect(page.getByText('총 10건')).toBeVisible();
  const listKeys = await page.locator('tbody tr td:first-child a').allTextContents();
  expect([...listKeys].sort()).toEqual([...keys].sort());

  await page.getByRole('link', { name: '칸반' }).click();
  await expect(page).toHaveURL(new RegExp(`/p/${p.slug}/board`));
  const columns = page.locator('section[aria-labelledby], [role="region"]').filter({
    has: page.getByRole('heading', { level: 2 }),
  });
  for (const name of ['접수', '분석·설계', '승인 대기', '개발·검증', '반영·배포', '완료', '취소']) {
    await expect(page.getByRole('region', { name })).toBeVisible();
  }
  void columns;
  const boardKeys = await page
    .locator('main a[href^="/t/"]')
    .evaluateAll((as) => as.map((a) => a.textContent ?? '').filter((t) => /-\d+$/.test(t)));
  expect([...new Set(boardKeys)].sort()).toEqual([...keys].sort());
});

test('필터는 두 보기에서 유지되고 새로고침해도 남는다', async ({ page, request }) => {
  const p = await makeProject(request, '웹3필터');
  await seedTenTickets(request, p.slug);

  await page.goto(`/p/${p.slug}/tickets`);
  await page.getByRole('button', { name: '미완료' }).click();
  await expect(page).toHaveURL(/quick=open/);
  await expect(page.getByText('총 8건')).toBeVisible();

  await page.reload();
  await expect(page.getByRole('button', { name: '미완료' })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await expect(page.getByText('총 8건')).toBeVisible();

  await page.getByRole('link', { name: '칸반' }).click();
  await expect(page).toHaveURL(/quick=open/);
  await expect(page.getByRole('button', { name: '미완료' })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await expect(page.getByRole('region', { name: /^완료/ })).toContainText('0');
  await page.reload();
  await expect(page.getByRole('region', { name: /^취소/ })).toContainText('0');
});

test('드래그는 취소 열만 허용한다', async ({ page, request }) => {
  const p = await makeProject(request, '웹3드래그');
  await seedTenTickets(request, p.slug);
  await page.goto(`/p/${p.slug}/board`);

  const card = page.getByRole('region', { name: /^접수/ }).locator('li > *').first();
  const drag = async (to: string): Promise<void> => {
    const a = await card.boundingBox();
    const b = await page.getByRole('region', { name: new RegExp(`^${to}`) }).boundingBox();
    if (!a || !b) throw new Error('위치를 읽을 수 없습니다');
    await page.mouse.move(a.x + a.width / 2, a.y + a.height / 2);
    await page.mouse.down();
    await page.mouse.move(a.x + a.width / 2 + 12, a.y + a.height / 2 + 12, { steps: 4 });
    await page.mouse.move(b.x + b.width / 2, b.y + 60, { steps: 12 });
    await page.mouse.up();
  };

  await drag('완료');
  await expect(page.getByText('이 상태 변경은 티켓의 버튼으로 하세요')).toBeVisible();
  await expect(page.getByRole('region', { name: /^완료/ })).toContainText('1');

  await drag('취소');
  // 취소 열에 놓으면 영향 확인 대화상자가 열린다(바로 취소하지 않는다).
  await expect(page.getByText(/티켓 취소$/).first()).toBeVisible();
  await expect(page.getByText('하위 티켓 0개, 남는 브랜치 0개, 미커밋 파일 0개')).toBeVisible();
  await page.getByRole('button', { name: '닫기' }).click();
  await expect(page.getByRole('region', { name: /^취소/ })).toContainText('1');
});
