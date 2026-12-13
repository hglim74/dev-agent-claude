import { test as base, expect, type APIRequestContext, type Page } from '@playwright/test';

// E2E 공통 도우미: 시험 서버의 제어 API(`/ctl/*`), 콘솔 오류 수집, 가로 스크롤 검사.

const PORT = Number(process.env.E2E_PORT ?? 8723);
const CTL = `http://127.0.0.1:${Number(process.env.E2E_CTL_PORT ?? PORT + 1)}`;
export const BASE = `http://127.0.0.1:${PORT}`;

export async function ctl<T = Record<string, any>>(
  request: APIRequestContext,
  action: string,
  body: Record<string, unknown> = {},
): Promise<T> {
  const r = await request.post(`${CTL}/ctl/${action}`, { data: body });
  if (!r.ok()) throw new Error(`ctl ${action} 실패: ${r.status()} ${await r.text()}`);
  return (await r.json()) as T;
}

let seq = 0;
/** 시험 사이에 겹치지 않는 짧은 이름 */
export const uniq = (p: string): string => `${p}${Date.now().toString(36)}${(seq++).toString(36)}`;

/** `slug` 접두어는 대문자 2~6자(예: `WXA`). 고유한 프로젝트를 만들고 슬러그·접두어를 돌려준다. */
export async function makeProject(
  request: APIRequestContext,
  name?: string,
): Promise<{ slug: string; prefix: string; name: string }> {
  const n = uniq('p');
  const slug = n.toLowerCase();
  const prefix =
    'P' +
    Math.random()
      .toString(36)
      .replace(/[^a-z]/g, '')
      .toUpperCase()
      .padEnd(6, 'X')
      .slice(0, 6);
  const nm = name ?? `프로젝트 ${n}`;
  await ctl(request, 'project', { slug, prefix, name: nm });
  return { slug, prefix, name: nm };
}

export const test = base.extend<{ consoleErrors: string[] }>({
  consoleErrors: async ({ page }, use) => {
    const errors: string[] = [];
    page.on('console', (m) => {
      if (m.type() === 'error') errors.push(m.text());
    });
    page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
    await use(errors);
  },
});
export { expect };

/** 페이지 가로 스크롤 0건(칸반 열 영역은 제외: 그 안의 스크롤은 허용한다). */
export async function expectNoHorizontalScroll(page: Page): Promise<void> {
  const r = await page.evaluate(() => ({
    sw: document.documentElement.scrollWidth,
    cw: document.documentElement.clientWidth,
    bw: document.body.scrollWidth,
  }));
  expect(r.sw, `scrollWidth ${r.sw} > clientWidth ${r.cw}`).toBeLessThanOrEqual(r.cw);
  expect(r.bw).toBeLessThanOrEqual(r.cw);
}

/** 여러 상태의 티켓 10건(ACC-WEB-3). 키 목록을 돌려준다. */
export async function seedTenTickets(
  request: APIRequestContext,
  project: string,
): Promise<string[]> {
  const specs: Array<{ status: string; waitingFor?: string }> = [
    { status: 'open' },
    { status: 'open' },
    { status: 'analyzing' },
    { status: 'spec_writing', waitingFor: 'answer' },
    { status: 'spec_approval', waitingFor: 'approval' },
    { status: 'planning' },
    { status: 'implementing' },
    { status: 'merging' },
    { status: 'done' },
    { status: 'canceled' },
  ];
  const keys: string[] = [];
  for (const [i, s] of specs.entries()) {
    const t = await ctl<{ key: string }>(request, 'ticket', {
      project,
      title: `시험 티켓 ${i + 1}`,
      ...s,
    });
    keys.push(t.key);
  }
  return keys;
}

/** `/api/v1` GET을 브라우저 세션(쿠키)으로 읽는다. */
export async function apiGet<T = any>(page: Page, url: string): Promise<T> {
  const r = await page.request.get(`/api/v1${url}`);
  expect(r.ok(), `${url} → ${r.status()}`).toBe(true);
  return (await r.json()) as T;
}
