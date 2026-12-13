import { fileURLToPath } from 'node:url';
import { defineConfig, devices } from '@playwright/test';

// 17 2.4·6.1절: E2E는 빌드한 PWA(`apps/web/dist`)를 시험 서버 프로세스(가짜 모의 주입)가 직접 제공하는 구성으로 돈다.
// 폭 4종: 360×800·768×1024·1200×800·1440×900. 웹킷은 호스트에 시스템 라이브러리가 있을 때만 켠다
// (`E2E_WEBKIT=1`). 없는 호스트는 사람 실행 항목이다(`docs/acceptance/`).

const HERE = fileURLToPath(new URL('.', import.meta.url));
const PORT = Number(process.env.E2E_PORT ?? 8723);
const CTL_PORT = Number(process.env.E2E_CTL_PORT ?? PORT + 1);
const BASE = `http://127.0.0.1:${PORT}`;
const WIDTHS = [
  { name: '360', width: 360, height: 800 },
  { name: '768', width: 768, height: 1024 },
  { name: '1200', width: 1200, height: 800 },
  { name: '1440', width: 1440, height: 900 },
] as const;

const resp = /responsive\.spec\.ts$/;
const mobileFlows = /acc-web-2\.spec\.ts$/;

const chromium = devices['Desktop Chrome'];
const webkit = devices['Desktop Safari'];

export default defineConfig({
  testDir: `${HERE}e2e`,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  forbidOnly: true,
  reporter: [['list']],
  outputDir: `${HERE}e2e/.results`,
  globalSetup: `${HERE}e2e/global-setup.ts`,
  use: {
    baseURL: BASE,
    storageState: `${HERE}e2e/.auth/state.json`,
    locale: 'ko-KR',
    timezoneId: 'Asia/Seoul',
    trace: 'retain-on-failure',
    serviceWorkers: 'block',
  },
  webServer: {
    // 저장소 루트에서 실행: 빌드 없이 TS를 읽는 tsx. `@devserver/source` 조건으로 shared 소스를 쓴다.
    command: 'npx tsx --conditions=@devserver/source apps/server/test/harness/e2e-server.ts',
    cwd: `${HERE}../..`,
    url: `${BASE}/healthz`,
    reuseExistingServer: false,
    timeout: 60_000,
    env: { E2E_PORT: String(PORT), E2E_CTL_PORT: String(CTL_PORT) },
    stdout: 'pipe',
    stderr: 'pipe',
  },
  projects: [
    // PC(1440×900): 모든 흐름 시험(반응형·모바일 전용은 제외)
    {
      name: 'chromium-1440',
      testIgnore: [resp, mobileFlows],
      use: { ...chromium, viewport: { width: 1440, height: 900 } },
    },
    // 폭별: 전체 라우트 + 3개 흐름(UT-1·2, ACC-WEB-2)
    ...WIDTHS.map((w) => ({
      name: `chromium-${w.name}-responsive`,
      testMatch: [resp, mobileFlows],
      use: { ...chromium, viewport: { width: w.width, height: w.height } },
    })),
    ...(process.env.E2E_WEBKIT === '1'
      ? [
          {
            name: 'webkit-360-responsive',
            testMatch: [resp, mobileFlows],
            use: { ...webkit, viewport: { width: 360, height: 800 } },
          },
          {
            name: 'webkit-768-responsive',
            testMatch: [resp, mobileFlows],
            use: { ...webkit, viewport: { width: 768, height: 1024 } },
          },
        ]
      : []),
  ],
});
