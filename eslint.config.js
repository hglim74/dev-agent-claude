// @ts-check
import js from '@eslint/js';
import tseslint from 'typescript-eslint';
import importPlugin from 'eslint-plugin-import';
import prettierRecommended from 'eslint-plugin-prettier/recommended';

// 02 6.2절 의존 방향: http → workflows → queue·engine → adapters·db.
// 모듈별로 import 해서는 안 되는 모듈 목록(역방향 import 금지).
const SERVER_SRC = './apps/server/src';
const forbidden = {
  http: [],
  workflows: ['http', 'selfheal', 'cleanup', 'resources', 'update'],
  queue: ['http', 'workflows', 'selfheal', 'cleanup', 'update'],
  engine: ['http', 'workflows', 'queue', 'selfheal', 'cleanup', 'resources', 'update'],
  selfheal: ['http'],
  resources: ['http', 'workflows', 'queue', 'engine', 'selfheal', 'cleanup', 'update'],
  cleanup: ['http', 'workflows', 'queue', 'engine', 'selfheal', 'resources', 'update'],
  update: ['http', 'workflows', 'queue', 'engine', 'selfheal', 'resources', 'cleanup'],
  adapters: ['http', 'workflows', 'queue', 'engine', 'selfheal', 'resources', 'cleanup', 'update'],
  db: [
    'http',
    'workflows',
    'queue',
    'engine',
    'selfheal',
    'resources',
    'cleanup',
    'update',
    'adapters',
  ],
};

const layerZones = Object.entries(forbidden).flatMap(([target, froms]) =>
  froms.map((from) => ({
    target: `${SERVER_SRC}/${target}`,
    from: `${SERVER_SRC}/${from}`,
    message: `02 6.2절 의존 방향 위반: ${target}은(는) ${from}을(를) import할 수 없습니다.`,
  })),
);

const appZones = [
  {
    target: './packages/shared',
    from: './apps',
    message: 'packages/shared는 앱을 import하지 않습니다.',
  },
  {
    target: './apps/web',
    from: './apps/server',
    message: '웹은 서버 코드를 import할 수 없습니다(shared 사용).',
  },
  {
    target: './apps/server',
    from: './apps/web',
    message: '서버는 웹 코드를 import할 수 없습니다(shared 사용).',
  },
];

export default tseslint.config(
  {
    ignores: [
      '**/dist/**',
      '**/coverage/**',
      'node_modules/**',
      '.claude-*-logs/**',
      'task/**',
      'apps/web/e2e/.results/**',
      'apps/web/e2e/.auth/**',
      'apps/web/playwright-report/**',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ['**/*.{ts,tsx}'],
    plugins: { import: importPlugin },
    settings: {
      'import/resolver': {
        typescript: { project: ['apps/*/tsconfig.json', 'packages/*/tsconfig.json'] },
      },
    },
    rules: {
      'import/no-restricted-paths': ['error', { zones: [...layerZones, ...appZones] }],
      '@typescript-eslint/consistent-type-imports': 'error',
    },
  },
  {
    // 업데이트·감시 프로세스: 의존성 없는 CommonJS(15 5.12절)
    files: ['deploy/updater/**/*.js'],
    languageOptions: {
      sourceType: 'commonjs',
      globals: {
        require: 'readonly',
        module: 'writable',
        process: 'readonly',
        Buffer: 'readonly',
        setTimeout: 'readonly',
        clearTimeout: 'readonly',
        URL: 'readonly',
      },
    },
    rules: { '@typescript-eslint/no-require-imports': 'off' },
  },
  {
    // E2E·시험 서버: JSON 응답을 느슨하게 다룬다
    files: ['apps/web/e2e/**/*.ts', 'apps/server/test/harness/e2e-server.ts'],
    rules: { '@typescript-eslint/no-explicit-any': 'off' },
  },
  {
    // 외부 프로세스 spawn은 adapters/에서만 (02 6.2절)
    files: ['apps/server/src/**/*.ts'],
    ignores: ['apps/server/src/adapters/**'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: ['child_process', 'node:child_process'].map((name) => ({
            name,
            message: '자식 프로세스 spawn은 adapters/에서만 허용됩니다(02 6.2절).',
          })),
        },
      ],
    },
  },
  prettierRecommended,
);
