import { ctl, expect, test } from './support';

// ACC-CLN-2: 정리 후보가 있어도 승인 전에는 삭제 0건이다. 재인증하고 승인한 항목만 지운다.

test('승인 전 삭제 0건, 재인증 후 승인한 항목만 삭제', async ({ page, request }) => {
  const { path: file } = await ctl<{ path: string }>(request, 'cleanupSeed');
  await page.goto('/system/cleanup');
  await page.getByRole('button', { name: '지금 정리' }).click();
  await page.getByRole('dialog').getByRole('button').last().click();
  const row = page.getByRole('checkbox', {
    name: new RegExp(file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')),
  });
  await expect(row).toBeVisible({ timeout: 30_000 });
  // 승인 없이 대기: 파일은 그대로
  expect((await ctl<{ exists: boolean }>(request, 'exists', { path: file })).exists).toBe(true);

  await row.check();
  await page.getByRole('button', { name: '삭제 검토' }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: '삭제', exact: true }).click();
  // 재인증 요구
  const state = await ctl<{ password: string }>(request, 'state');
  await expect(page.getByRole('dialog', { name: '재인증' })).toBeVisible();
  expect((await ctl<{ exists: boolean }>(request, 'exists', { path: file })).exists).toBe(true);
  const { code } = await ctl<{ code: string }>(request, 'totp');
  await page.getByLabel('암호').fill(state.password);
  await page.getByLabel('인증 코드').fill(code);
  await page.getByRole('button', { name: '확인', exact: true }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: '삭제', exact: true }).click();
  await expect
    .poll(async () => (await ctl<{ exists: boolean }>(request, 'exists', { path: file })).exists, {
      timeout: 20_000,
    })
    .toBe(false);
});
