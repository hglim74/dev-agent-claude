import { ctl, expect, makeProject, test } from './support';

// ACC-TKT-1: active 프로젝트 2개에 티켓을 만들고 전체·프로젝트 대시보드를 연다.
// 내 응답 대기·상태별 수가 범위에 맞고 변경이 5초 이내에 반영된다.

test('전체·프로젝트 대시보드의 수가 범위에 맞고 변경이 5초 안에 반영된다', async ({
  page,
  request,
}) => {
  const a = await makeProject(request, '대시A');
  const b = await makeProject(request, '대시B');
  await ctl(request, 'ticket', { project: a.slug, title: 'A-접수1' });
  const qa = await ctl<{ key: string }>(request, 'ticket', { project: a.slug, title: 'A-질문' });
  await ctl(request, 'question', { ticket: qa.key });
  await ctl(request, 'ticket', { project: b.slug, title: 'B-구현', status: 'implementing' });

  await page.goto(`/p/${a.slug}`);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('대시보드 · 대시A');
  await expect(page.getByRole('link', { name: /^내 대기 1/ })).toBeVisible();
  await expect(page.getByRole('link', { name: '접수 1' })).toBeVisible();
  await expect(page.getByRole('link', { name: '분석·설계 1' })).toBeVisible(); // 질문 대기(spec 작성 중)
  await expect(page.getByRole('link', { name: '개발·검증 0' })).toBeVisible();

  await page.goto(`/p/${b.slug}`);
  await expect(page.getByRole('link', { name: /^내 대기 0/ })).toBeVisible();
  await expect(page.getByRole('link', { name: '개발·검증 1' })).toBeVisible();
  await expect(page.getByRole('link', { name: '접수 0' })).toBeVisible();

  // 전체 범위: 두 프로젝트의 행이 모두 있다
  await page.goto('/');
  const row = (n: string) => page.getByRole('row').filter({ hasText: n });
  await expect(row('대시A')).toHaveCount(1);
  await expect(row('대시B')).toHaveCount(1);

  // 열어 둔 화면이 5초 안에 바뀐다(SSE)
  await page.goto(`/p/${a.slug}`);
  await expect(page.getByRole('link', { name: '접수 1' })).toBeVisible();
  await ctl(request, 'ticket', { project: a.slug, title: 'A-접수2' });
  await expect(page.getByRole('link', { name: '접수 2' })).toBeVisible({ timeout: 5_000 });
  await ctl(request, 'setStatus', { ticket: qa.key, status: 'done' }).catch(() => undefined);
});
