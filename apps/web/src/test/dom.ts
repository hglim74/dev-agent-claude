import '@testing-library/jest-dom/vitest';
import { cleanup } from '@testing-library/react';
import { afterEach } from 'vitest';

// 시험 파일마다 `import './test/dom'`(상대 경로)로 DOM 매처와 자동 정리를 켠다.
afterEach(() => {
  cleanup();
  globalThis.localStorage?.clear();
});
