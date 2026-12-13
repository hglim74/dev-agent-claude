import { apiGet, ctl, expect, makeProject, test } from './support';

// ACC-SLK-1·2: Slack은 발송 전용이다(모의 Slack 서버에 읽기 API 경로 없음).
// SLK-1: 질문 알림 메시지에 요약(500자 이내)과 "답변은 웹에서: <링크>" 하나, 선택지·버튼 없음, 읽기 호출 0건,
//        웹에서 답하면 5초 안에 작업이 대기열에 들어간다.
// SLK-2: 발송이 항상 실패해도 3회 재시도 후 로그에 남고 티켓 상태·작업은 영향 없다.

interface SlackCalls {
  calls: Array<{ path: string; body: { text?: string; blocks?: unknown; attachments?: unknown } }>;
  forbidden: string[];
}

test('SLK-1: 질문 메시지는 요약+웹 링크뿐이고, 웹에서 답하면 재개된다', async ({
  page,
  request,
}) => {
  const p = await makeProject(request, 'Slack1');
  const t = await ctl<{ key: string }>(request, 'ticket', { project: p.slug, title: 'Slack 질문' });
  await ctl(request, 'question', { ticket: t.key });

  let call: SlackCalls['calls'][number] | undefined;
  await expect
    .poll(
      async () => {
        const s = await ctl<SlackCalls>(request, 'slack');
        call = s.calls.find((c) => (c.body.text ?? '').includes(t.key));
        return Boolean(call);
      },
      { timeout: 20_000 },
    )
    .toBe(true);
  const text = call!.body.text ?? '';
  expect(text.length).toBeLessThanOrEqual(500);
  expect(text.match(/답변은 웹에서: \S+/g)).toHaveLength(1);
  expect(text.match(/https?:\/\/\S+/g)).toHaveLength(1);
  expect(text).toContain(`/t/${t.key}`);
  expect(call!.body.blocks).toBeUndefined(); // 선택지·버튼 없음
  expect(call!.body.attachments).toBeUndefined();
  expect(text).not.toMatch(/오프라인 기능 제외|기기에 저장/); // 선택지 본문도 싣지 않는다

  // 사람이 Slack에 `1`을 답해도 서버는 읽지 않는다 → 티켓은 계속 질문 대기
  expect((await ctl<SlackCalls>(request, 'slack')).forbidden).toEqual([]);
  expect((await apiGet<any>(page, `/tickets/${t.key}`)).waitingFor).toBe('answer');

  // 웹에서 답하면 5초 안에 작업이 대기열에 들어간다
  await page.goto(`/t/${t.key}`);
  await page.getByRole('button', { name: /^1\. 오프라인 기능 제외/ }).click();
  await page.getByRole('button', { name: '보내기', exact: true }).click();
  await expect
    .poll(
      async () =>
        (await apiGet<any>(page, `/tickets/${t.key}/jobs`)).items.some(
          (j: any) => j.state === 'queued',
        ),
      {
        timeout: 5_000,
      },
    )
    .toBe(true);
  expect((await ctl<SlackCalls>(request, 'slack')).forbidden).toEqual([]);
});

test('SLK-2: 발송이 계속 실패해도 3회 재시도 뒤 로그에 남고 티켓은 영향 없다', async ({
  page,
  request,
}) => {
  const p = await makeProject(request, 'Slack2');
  const t = await ctl<{ key: string }>(request, 'ticket', { project: p.slug, title: 'Slack 실패' });
  await ctl(request, 'slackFail', { status: 500 });
  try {
    await ctl(request, 'question', { ticket: t.key });
    // 재시도 대기(10초·1분·5분)는 서버 시계를 앞으로 돌려 건너뛴다. 실제 대기 없음.
    await expect
      .poll(
        async () => {
          await ctl(request, 'skew', { ms: 6 * 60_000 });
          const d = await apiGet<{
            items: Array<{ channel: string; state: string; attemptCount: number }>;
          }>(page, '/notification-deliveries?state=failed');
          return d.items.some((i) => i.channel === 'slack' && i.attemptCount >= 3);
        },
        { timeout: 40_000, intervals: [1_500] },
      )
      .toBe(true);
    const tk = await apiGet<any>(page, `/tickets/${t.key}`);
    expect(tk.waitingFor).toBe('answer'); // 상태는 그대로
    const jobs = await apiGet<{ items: Array<{ state: string }> }>(page, `/tickets/${t.key}/jobs`);
    expect(jobs.items.map((j) => j.state)).toEqual(['waiting']);

    await page.goto('/logs/notifications');
    await expect(page.getByRole('main')).toContainText(/slack/i);
  } finally {
    await ctl(request, 'slackFail', { status: 0 });
  }
});
