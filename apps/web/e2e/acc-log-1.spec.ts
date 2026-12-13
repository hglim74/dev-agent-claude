import { apiGet, ctl, expect, makeProject, test } from './support';

// ACC-LOG-1: 검증 명령이 실패해 구현 run이 재시도를 소진하면, 웹에서 프롬프트·출력·종료 코드·검증 출력·
// commit 해시를 모두 볼 수 있고 "장애 티켓 만들기"가 채워진 이슈 화면을 연다.

test('실패한 run의 원본 로그·종료 코드·commit과 장애 티켓 만들기', async ({ page, request }) => {
  const p = await makeProject(request, '로그1');
  const t = await ctl<{ key: string }>(request, 'ticket', {
    project: p.slug,
    title: '검증 실패 티켓',
  });
  const r = await ctl<{ runId: string }>(request, 'run', {
    ticket: t.key,
    status: 'failed',
    prompt: '구현 프롬프트 본문 LOG1',
    stream: '{"type":"assistant","message":"작업 출력 LOG1"}\n',
    stderr: 'npm test 실패 출력 LOG1',
  });

  await page.goto(`/runs/${r.runId}`);
  await expect(page.getByRole('heading', { name: 'run #1' })).toBeVisible();
  const side = page.getByRole('complementary', { name: '실행 정보' });
  await expect(side).toContainText('종료 코드');
  await expect(side).toContainText('검증 종료 코드');
  await expect(side).toContainText('검증 명령이 실패했습니다.');
  await expect(side).toContainText('abc1234'); // commit 해시

  // 원본(프롬프트·스트림·표준 오류)을 내려받을 수 있다
  await page.getByText('원본', { exact: true }).click();
  for (const name of ['프롬프트', '스트림', '표준 오류']) {
    await expect(page.getByRole('link', { name })).toBeVisible();
  }
  const raw = async (file: string): Promise<string> =>
    (await page.request.get(`/api/v1/runs/${r.runId}/log?file=${file}`)).text();
  expect(await raw('prompt')).toContain('구현 프롬프트 본문 LOG1');
  expect(await raw('stream')).toContain('작업 출력 LOG1');
  expect(await raw('stderr')).toContain('npm test 실패 출력 LOG1');

  // 서버 로그를 runId로 찾을 수 있는 API가 있다(S-24 로그 탭이 쓰는 같은 API)
  const logs = await page.request.get(`/api/v1/system/logs?q=${r.runId}`);
  expect([200, 204]).toContain(logs.status());

  // 프로젝트 로그의 "장애 티켓 만들기"는 채워진 이슈 화면을 연다
  await page.goto(`/p/${p.slug}/logs`);
  await page.getByRole('link', { name: '장애 티켓 만들기' }).first().click();
  await expect(page).toHaveURL(new RegExp(`/p/${p.slug}/tickets/new\\?`));
  await expect(page.getByRole('radio', { name: '이슈' })).toBeChecked();
  const title = await page.getByRole('textbox', { name: /^제목/ }).inputValue();
  expect(title.length).toBeGreaterThan(0);
  expect(await page.getByRole('textbox', { name: '설명' }).inputValue()).toContain(r.runId);
  void apiGet;
});
