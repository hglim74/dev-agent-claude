import { apiGet, ctl, expect, makeProject, test } from './support';

// ACC-TKT-4: AI가 선택지 2개의 질문을 내면 선택지 1을 눌러 답한다 → question·answer 코멘트가 남고,
// 5초 이내에 작업이 대기열에 들어간다. 답하지 않으면 계속 대기한다. (알림 60초 수신은 사람이 확인: docs/acceptance/M1.md)

test('질문에 선택지 1로 답하면 answer 코멘트가 남고 작업이 대기열에 들어간다', async ({
  page,
  request,
}) => {
  const p = await makeProject(request, '질문');
  const t = await ctl<{ key: string }>(request, 'ticket', { project: p.slug, title: '질문 티켓' });
  await ctl(request, 'question', { ticket: t.key });

  // 답하지 않으면 계속 대기
  await page.goto('/inbox');
  await expect(page.getByText(t.key)).toBeVisible();
  const before = await apiGet<{ waitingFor: string }>(page, `/tickets/${t.key}`);
  expect(before.waitingFor).toBe('answer');

  const item = page.getByRole('listitem').filter({ hasText: t.key });
  const head = item.getByRole('button', { name: new RegExp(t.key) }).first();
  if ((await head.getAttribute('aria-expanded')) !== 'true') await head.click();
  await item.getByRole('button', { name: /^1\. 오프라인 기능 제외/ }).click();
  // 선택지를 누르면 확인 시트가 열리고 "보내기"로 확정한다(13 6.4절).
  await page.getByRole('button', { name: '보내기', exact: true }).click();

  await expect(page.getByText(t.key)).toBeHidden({ timeout: 5_000 });
  const comments = await apiGet<{ items: Array<{ kind: string; body: string }> }>(
    page,
    `/tickets/${t.key}/comments?order=asc`,
  );
  expect(comments.items.map((c) => c.kind)).toEqual(expect.arrayContaining(['question', 'answer']));
  expect(comments.items.find((c) => c.kind === 'answer')!.body).toContain('선택지 1');

  await expect
    .poll(async () => (await apiGet<any>(page, `/tickets/${t.key}`)).waitingFor, { timeout: 5_000 })
    .toBe('none');
  const jobs = await apiGet<{ items: Array<{ state: string }> }>(page, `/tickets/${t.key}/jobs`);
  expect(jobs.items.some((j) => j.state === 'queued')).toBe(true);
});
