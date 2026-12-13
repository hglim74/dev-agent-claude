import { ctl, expect, makeProject, test } from './support';

// ACC-LOG-2: AI 출력·명령 로그에 비밀값 시험 토큰이 나와도 로그·코멘트·알림에 원문 0건.
// 저장할 때 마스킹하고(시드는 엔진과 같은 마스커를 거침), 내려줄 때 한 번 더 마스킹한다(SEC-32).

const TOKEN = 'ghp_E2eSecretTokenValue0123456789abcdef';

test('토큰 원문이 로그·코멘트·알림 어디에도 없다', async ({ page, request }) => {
  const p = await makeProject(request, '로그2');
  const t = await ctl<{ key: string }>(request, 'ticket', { project: p.slug, title: '토큰 티켓' });
  await ctl(request, 'comment', { ticket: t.key, body: `출력에 ${TOKEN} 이 섞였습니다` });
  const masked = await ctl<{ runId: string }>(request, 'run', {
    ticket: t.key,
    status: 'failed',
    prompt: `프롬프트 ${TOKEN}`,
    stderr: `오류 ${TOKEN}`,
  });
  // 저장본에 토큰이 남아 있는 가상 사고: 내려주는 단계가 한 번 더 지워야 한다.
  const leaked = await ctl<{ runId: string; logDir: string }>(request, 'run', {
    ticket: t.key,
    status: 'failed',
    raw: true,
    prompt: `원본 ${TOKEN}`,
    stderr: `원본 ${TOKEN}`,
  });

  // 화면: 티켓 코멘트
  await page.goto(`/t/${t.key}`);
  await expect(page.getByText('출력에', { exact: false })).toBeVisible();
  expect(await page.locator('body').innerText()).not.toContain(TOKEN);

  // 알림 목록·발송 로그·코멘트 API 응답
  for (const url of [
    `/api/v1/tickets/${t.key}/comments?order=asc`,
    '/api/v1/notifications',
    '/api/v1/notification-deliveries',
  ]) {
    expect(await (await page.request.get(url)).text(), url).not.toContain(TOKEN);
  }
  for (const run of [masked, leaked]) {
    for (const file of ['prompt', 'stderr']) {
      const body = await (
        await page.request.get(`/api/v1/runs/${run.runId}/log?file=${file}`)
      ).text();
      expect(body, `${run.runId} ${file}`).not.toContain(TOKEN);
      expect(body).toContain('***');
    }
  }

  // 데이터 루트 전체(DB·서버 로그·run 로그)에서 원문 0건. 저장본이 일부러 새게 만든 run 폴더만 뺀다.
  const g = await ctl<{ hits: string[] }>(request, 'grep', {
    needle: TOKEN,
    exclude: [leaked.logDir],
  });
  expect(g.hits).toEqual([]);
});
