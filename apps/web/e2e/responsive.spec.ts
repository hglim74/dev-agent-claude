import AxeBuilder from '@axe-core/playwright';
import {
  ctl,
  expect,
  expectNoHorizontalScroll,
  makeProject,
  seedTenTickets,
  test,
} from './support';

// 17 6.1절: 폭 4종(360×800·768×1024·1200×800·1440×900)에서 주요 화면이 가로 스크롤 0건·콘솔 오류 0건이고
// 치명적 접근성 위반(axe critical)이 없다. 폭은 Playwright 프로젝트(`chromium-<폭>-responsive`)가 정한다.

test('주요 화면은 가로 스크롤과 콘솔 오류 없이 열린다', async ({
  page,
  request,
  consoleErrors,
}) => {
  const p = await makeProject(request, '반응형');
  const keys = await seedTenTickets(request, p.slug);
  await ctl(request, 'question', { ticket: keys[3]! });
  // `GET /personas`는 M2 API다. 화면은 없으면 생략하도록 만들어져 있어 빈 목록으로 대신한다.
  await page.route('**/api/v1/personas', (r) => r.fulfill({ json: { items: [] } }));
  const missing: string[] = [];
  page.on('response', (r) => {
    if (r.status() === 404) missing.push(r.url());
  });
  const routes = [
    '/',
    `/p/${p.slug}`,
    `/p/${p.slug}/tickets`,
    `/p/${p.slug}/board`,
    `/p/${p.slug}/tickets/new`,
    `/t/${keys[3]!}`,
    '/inbox',
    '/projects',
    `/p/${p.slug}/settings`,
    '/settings',
    '/notifications',
    '/logs/audit',
    '/logs/notifications',
    '/system',
    // `/system/resources`는 실제 큐 감독자가 있어야 열리는 API라(시험 서버는 NoopSupervisor) 통합 시험이 맡는다.
    '/system/cleanup',
    '/account',
  ];
  for (const r of routes) {
    await page.goto(r);
    await expect(page.getByRole('main')).toBeVisible();
    await page.waitForLoadState('networkidle');
    await expectNoHorizontalScroll(page);
    const axe = await new AxeBuilder({ page }).analyze();
    const critical = axe.violations.filter((v) => v.impact === 'critical');
    expect(critical.map((v) => `${r}: ${v.id}`)).toEqual([]);
  }
  expect(missing).toEqual([]);
  expect(consoleErrors).toEqual([]);
});
