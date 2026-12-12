import { defineConfig } from 'vitest/config';

// 계약 시험(17 3.2절): 실제 `claude`를 호출하므로 verify·일반 시험 환경 설정(setup.ts의 차단 장치)을 쓰지 않는다.
export default defineConfig({
  test: {
    name: 'contract',
    include: ['apps/server/test/contract/**/*.test.ts'],
    testTimeout: 600_000,
    hookTimeout: 600_000,
    fileParallelism: false,
  },
});
