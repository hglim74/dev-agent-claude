import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

// 샌드박스 시험(ST-4~6, 17 3.2절): 실제 `bwrap`을 호출하므로 일반 시험의 setup.ts(env·fs 가드)를 쓰지 않는다.
// 시험은 자기 임시 폴더(`/tmp/devserver-sandbox-<난수>/`)만 쓴다.
export default defineConfig({
  resolve: {
    alias: {
      '@devserver/shared': fileURLToPath(
        new URL('./packages/shared/src/index.ts', import.meta.url),
      ),
    },
  },
  test: {
    name: 'sandbox',
    include: ['apps/server/test/sandbox/**/*.test.ts'],
    testTimeout: 60_000,
    fileParallelism: false,
  },
});
