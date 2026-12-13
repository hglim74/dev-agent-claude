import { expect, test as base, ctl } from './support';

// ACC-WEB-1: 암호+TOTP로 로그인하면 대시보드가 열리고, 암호만으로는 세션이 생기지 않으며,
// 로그인 없는 API는 401이다. (사내망 밖 회선 접속은 설치 점검 때 사람이 수동 1회: docs/acceptance/M1.md)

const test = base.extend({});
test.use({ storageState: { cookies: [], origins: [] } });

test('암호만으로는 세션이 없고, 암호+TOTP로 로그인하면 대시보드가 열린다', async ({
  page,
  request,
  baseURL,
}) => {
  const s = await ctl<{ username: string; password: string }>(request, 'state');

  // 로그인 없는 API는 401
  const anon = await request.get(`${baseURL}/api/v1/tickets`);
  expect(anon.status()).toBe(401);

  await page.goto('/tickets');
  await expect(page).toHaveURL(/\/login\?next=/);
  await page.getByLabel('사용자').fill(s.username);
  await page.getByLabel('암호').fill(s.password);
  await page.getByRole('button', { name: '로그인' }).click();
  await expect(page.getByRole('heading', { name: '2단계 인증' })).toBeVisible();

  // 암호 단계만 통과한 상태에서는 보호 API가 401
  expect((await page.request.get('/api/v1/tickets')).status()).toBe(401);

  // 틀린 코드는 거부
  await page.getByLabel('인증 코드').fill('000000');
  await page.getByRole('button', { name: '확인' }).click();
  await expect(page.locator('#login-error')).toContainText('로그인할 수 없습니다');

  const { code } = await ctl<{ code: string }>(request, 'totp');
  await page.getByLabel('인증 코드').fill(code);
  await page.getByRole('button', { name: '확인' }).click();
  await expect(page).toHaveURL(/\/tickets$/);
  expect((await page.request.get('/api/v1/tickets')).status()).toBe(200);

  await page.goto('/');
  await expect(page.getByRole('heading', { level: 1 })).toContainText('대시보드');
});

test('암호가 틀리면 계정 존재 여부를 알리지 않는 같은 문구로 실패한다', async ({ page }) => {
  await page.goto('/login');
  await page.getByLabel('사용자').fill('nobody');
  await page.getByLabel('암호').fill('wrong-password-123');
  await page.getByRole('button', { name: '로그인' }).click();
  await expect(page.locator('#login-error')).toHaveText('로그인할 수 없습니다.');
});
