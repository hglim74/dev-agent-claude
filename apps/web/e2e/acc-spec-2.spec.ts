import { apiGet, ctl, expect, makeProject, test } from './support';

// ACC-SPEC-2: 티켓 2건이 같은 문서를 차례로 수정·머지 → 문서 이력에 v(N+1), v(N+2)와 티켓키·commit이 보이고,
// 티켓 키로 이력을 찾을 수 있다.

test('두 티켓의 연속 수정이 이력에 버전·티켓키·commit으로 남는다', async ({ page, request }) => {
  const p = await makeProject(request, 'spec이력');
  await ctl(request, 'specRepo', { project: p.slug });
  const t1 = await ctl<{ key: string }>(request, 'ticket', { project: p.slug, title: '첫 수정' });
  const t2 = await ctl<{ key: string }>(request, 'ticket', { project: p.slug, title: '둘째 수정' });
  const m1 = await ctl<{ sha: string }>(request, 'specMerge', {
    ticket: t1.key,
    path: 'spec/auth.md',
    content: '# 인증\n\n로그인 4회 실패 시 잠금\n',
    summary: '4회로 변경',
  });
  const m2 = await ctl<{ sha: string }>(request, 'specMerge', {
    ticket: t2.key,
    path: 'spec/auth.md',
    content: '# 인증\n\n로그인 4회 실패 시 15분 잠금\n',
    summary: '15분 잠금',
  });

  await page.goto(`/p/${p.slug}/spec?path=spec/auth.md`);
  await page.getByRole('button', { name: '지금 동기화' }).click();
  await page.goto(`/p/${p.slug}/spec/history?path=spec/auth.md`);

  const rows = page.locator('.spec-history-table tbody tr');
  await expect(rows).toHaveCount(3);
  await expect(rows.filter({ hasText: t1.key })).toContainText(m1.sha.slice(0, 7));
  await expect(rows.filter({ hasText: t2.key })).toContainText(m2.sha.slice(0, 7));
  await expect(rows.filter({ hasText: t2.key })).toContainText(/v\d+/);

  // 티켓 → 문서 개정 연결(API)
  const revs = await apiGet<{ items: Array<{ ticketKey: string | null }> }>(
    page,
    `/projects/${p.slug}/spec/history?path=spec/auth.md`,
  );
  expect(revs.items.map((r) => r.ticketKey)).toEqual(expect.arrayContaining([t1.key, t2.key]));
});
