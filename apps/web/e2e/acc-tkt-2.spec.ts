import { apiGet, ctl, expect, makeProject, test } from './support';

// ACC-TKT-2: AI run이 실행된 티켓들 — 모든 run에 티켓 ID가 있고 시작·종료 코멘트가 각 1건 이상, 티켓 없는 run 0건.

test('모든 run에 티켓이 있고 시작·종료 코멘트가 있다', async ({ page, request }) => {
  const p = await makeProject(request, 'run대조');
  const keys: string[] = [];
  for (const [i, status] of (['succeeded', 'failed', 'succeeded'] as const).entries()) {
    const t = await ctl<{ key: string }>(request, 'ticket', { project: p.slug, title: `run ${i}` });
    await ctl(request, 'run', { ticket: t.key, status });
    keys.push(t.key);
  }
  const proj = await apiGet<{ id: string }>(page, `/projects/${p.slug}`);
  const runs = await apiGet<{ items: Array<{ id: string; ticketId: string | null }> }>(
    page,
    `/runs?projectId=${proj.id}&limit=100`,
  );
  expect(runs.items).toHaveLength(3);
  expect(runs.items.every((r) => Boolean(r.ticketId))).toBe(true);

  for (const key of keys) {
    const cm = await apiGet<{ items: Array<{ runId: string | null; kind: string; body: string }> }>(
      page,
      `/tickets/${key}/comments?order=asc`,
    );
    const mine = runs.items.filter((r) => cm.items.some((c) => c.runId === r.id));
    expect(mine).toHaveLength(1);
    const forRun = cm.items.filter((c) => c.runId === mine[0]!.id);
    expect(forRun.length).toBeGreaterThanOrEqual(2); // 시작·종료
  }

  // 화면: 프로젝트 로그의 run 표에 티켓키가 모두 나온다
  await page.goto(`/p/${p.slug}/logs`);
  for (const key of keys) await expect(page.getByRole('link', { name: key }).first()).toBeVisible();
});
