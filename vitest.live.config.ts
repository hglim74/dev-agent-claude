import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

// 실서비스 확인(17 4절): 실제 `claude`·`gh`·시험용 GitHub 저장소를 쓴다. 사람이 `npm run test:live`로만 실행한다.
// verify·CI·`verifyCommand`에는 넣지 않으며, 일반 시험의 차단 장치(setup.ts)는 쓰지 않는다.
export default defineConfig({
  resolve: {
    alias: {
      '@devserver/shared': fileURLToPath(
        new URL('./packages/shared/src/index.ts', import.meta.url),
      ),
    },
  },
  test: {
    name: 'live',
    include: ['apps/server/test/live/**/*.live.test.ts'],
    testTimeout: 3_600_000,
    hookTimeout: 600_000,
    fileParallelism: false,
  },
});
