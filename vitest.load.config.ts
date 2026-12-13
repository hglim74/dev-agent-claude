import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

// 부하 시험(NFR-7·8·10·22): 일반 `verify`에는 넣지 않고 `npm run test:load`로만 실행한다.
// 일반 시험과 같은 setup(env·fs 가드)을 쓴다. 시험은 인메모리 DB와 `inject`로 서버를 직접 호출한다.
export default defineConfig({
  resolve: {
    alias: {
      '@devserver/shared': fileURLToPath(
        new URL('./packages/shared/src/index.ts', import.meta.url),
      ),
    },
  },
  test: {
    name: 'load',
    setupFiles: ['./apps/server/test/harness/setup.ts'],
    include: ['apps/server/test/load/**/*.test.ts'],
    testTimeout: 300_000,
    fileParallelism: false,
  },
});
