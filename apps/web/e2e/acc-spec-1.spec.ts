import { apiGet, ctl, expect, makeProject, test } from './support';

// ACC-SPEC-1: spec이 있는 프로젝트에서 문서를 열고, 승인 대기 티켓의 브랜치에서 편집·저장한다
// → 트리·Mermaid 렌더링이 보이고, 저장 1회가 commit 1개이며 승인 요청이 새 해시로 다시 생긴다.

test('문서를 열어 편집·저장하면 commit 1개와 새 승인 요청이 생긴다', async ({ page, request }) => {
  const p = await makeProject(request, 'spec편집');
  await ctl(request, 'specRepo', { project: p.slug });
  const t = await ctl<{ key: string; approvalId: string; commitSha: string }>(
    request,
    'specTicket',
    {
      project: p.slug,
    },
  );

  await page.goto(`/p/${p.slug}/spec?ref=${t.key}&path=spec/auth.md`);
  await expect(
    page
      .getByRole('tree')
      .or(page.getByRole('navigation', { name: '문서 트리' }))
      .first(),
  ).toBeVisible();
  await expect(page.getByText('로그인 3회 실패 시 잠금')).toBeVisible();
  await expect(
    page.locator('.spec-doc svg, .spec-doc .mermaid, .spec-doc pre').first(),
  ).toBeVisible();

  await page.getByRole('link', { name: '편집', exact: true }).click();
  const editor = page.getByRole('textbox', { name: '편집' });
  await expect(editor).toHaveValue(/3회/);
  await editor.fill('# 인증\n\n로그인 4회 실패 시 잠금\n');
  await page.getByLabel(/변경 요약/).fill('잠금 횟수 4회');
  await page.getByRole('button', { name: '저장', exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/p/${p.slug}/spec\\?`));
  await expect(page.getByText('로그인 4회 실패 시 잠금')).toBeVisible();

  const list = await apiGet<{ items: Array<{ id: string; state: string; commitSha: string }> }>(
    page,
    `/tickets/${t.key}/approvals`,
  );
  const pending = list.items.filter((a) => a.state === 'pending');
  expect(pending).toHaveLength(1);
  expect(pending[0]!.commitSha).not.toBe(t.commitSha);
  expect(list.items.find((a) => a.id === t.approvalId)!.state).toBe('expired');
});
