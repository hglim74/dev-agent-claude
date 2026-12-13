import { ctl, expect, makeProject, seedTenTickets, test } from './support';

// ACC-WEB-4: PC(1440px)에서 왼쪽 내비게이션, 칸반, 본문+속성 패널의 티켓 상세가 13 문서의 배치와 같다.
// 13 문서 배치와의 최종 대조는 사람이 한다: 이 시험이 1440px 화면 캡처를 첨부한다.

test('칸반: 왼쪽 내비게이션 + 7개 열이 가로로 놓인다', async ({ page, request }, info) => {
  const p = await makeProject(request, '웹4');
  await seedTenTickets(request, p.slug);
  await page.goto(`/p/${p.slug}/board`);
  const nav = page.getByRole('navigation', { name: '주 메뉴' });
  await expect(nav).toBeVisible();
  const main = page.getByRole('main');
  const nb = (await nav.boundingBox())!;
  const mb = (await main.boundingBox())!;
  expect(nb.x + nb.width).toBeLessThanOrEqual(mb.x + 1); // 내비게이션은 본문 왼쪽
  expect(nb.height).toBeGreaterThan(400); // 세로로 긴 사이드 내비게이션

  const names = ['접수', '분석·설계', '승인 대기', '개발·검증', '반영·배포', '완료', '취소'];
  const tops: number[] = [];
  let prevX = -1;
  for (const n of names) {
    const box = (await page.getByRole('region', { name: new RegExp(`^${n}`) }).boundingBox())!;
    expect(box.x).toBeGreaterThan(prevX);
    prevX = box.x;
    tops.push(Math.round(box.y));
  }
  expect(new Set(tops).size).toBe(1); // 7개 열이 같은 줄
  await info.attach('board-1440.png', { body: await page.screenshot(), contentType: 'image/png' });
});

test('티켓 상세: 본문 오른쪽에 속성 패널', async ({ page, request }, info) => {
  const p = await makeProject(request, '웹4상세');
  const t = await ctl<{ key: string }>(request, 'ticket', { project: p.slug, title: '상세 배치' });
  await page.goto(`/t/${t.key}`);
  const article = page.getByRole('article');
  const side = page.getByRole('complementary', { name: '속성' });
  await expect(side).toBeVisible();
  void article;
  const body = (await page.getByRole('region', { name: '설명' }).boundingBox())!;
  const s = (await side.boundingBox())!;
  expect(s.x).toBeGreaterThanOrEqual(body.x + body.width - 1); // 속성 패널이 본문 오른쪽
  await expect(page.getByRole('tablist', { name: '타임라인' })).toBeVisible();
  await info.attach('detail-1440.png', { body: await page.screenshot(), contentType: 'image/png' });
});
