import { defineConfig } from 'vitest/config';

// unit: *.test.ts, int: *.int.test.ts (분리 실행). 커버리지 기준은 17 2.1절.
export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: 'unit',
          setupFiles: ['./apps/server/test/harness/setup.ts'],
          include: ['{apps,packages}/**/*.test.ts'],
          exclude: ['**/node_modules/**', '**/dist/**', '**/*.int.test.ts', '**/test/contract/**'],
        },
      },
      {
        test: {
          name: 'int',
          setupFiles: ['./apps/server/test/harness/setup.ts'],
          include: ['{apps,packages}/**/*.int.test.ts'],
          exclude: ['**/node_modules/**', '**/dist/**', '**/test/contract/**'],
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
