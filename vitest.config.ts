import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

// unit: *.test.ts, int: *.int.test.ts (분리 실행). 커버리지 기준은 17 2.1절.
// 워크스페이스 패키지는 빌드 없이 소스를 직접 쓴다(tsc는 customConditions로 같은 효과).
const resolve = {
  alias: {
    '@devserver/shared': fileURLToPath(new URL('./packages/shared/src/index.ts', import.meta.url)),
  },
};

export default defineConfig({
  test: {
    projects: [
      {
        resolve,
        test: {
          name: 'unit',
          testTimeout: 20_000,
          setupFiles: ['./apps/server/test/harness/setup.ts'],
          include: ['{apps,packages}/**/*.test.{ts,tsx}'],
          exclude: [
            '**/node_modules/**',
            '**/dist/**',
            '**/*.int.test.ts',
            '**/test/contract/**',
            '**/test/sandbox/**',
            '**/test/load/**',
          ],
        },
      },
      {
        resolve,
        test: {
          name: 'int',
          testTimeout: 20_000,
          setupFiles: ['./apps/server/test/harness/setup.ts'],
          include: ['{apps,packages}/**/*.int.test.ts'],
          exclude: [
            '**/node_modules/**',
            '**/dist/**',
            '**/test/contract/**',
            '**/test/sandbox/**',
            '**/test/load/**',
          ],
        },
      },
    ],
    coverage: {
      provider: 'v8',
      include: ['apps/*/src/**/*.ts', 'packages/*/src/**/*.ts'],
      reporter: ['text-summary', 'lcov'],
      thresholds: {
        lines: 75,
        'apps/server/src/engine/**': { branches: 90 },
        'apps/server/src/workflows/**': { branches: 90 },
        'apps/server/src/http/auth/**': { branches: 90 },
        'apps/server/src/config/secrets/**': { branches: 90 },
        'apps/server/src/resources/**': { branches: 95 },
        'apps/server/src/cleanup/**': { branches: 95 },
        'apps/server/src/selfheal/**': { branches: 95 },
        'apps/server/src/update/**': { branches: 95 },
      },
    },
  },
});
