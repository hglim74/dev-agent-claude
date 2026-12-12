import { BwrapRunner } from './bwrap-runner.js';
import type { BwrapRunnerOptions } from './bwrap-runner.js';
import type { SandboxRunner } from './types.js';

export * from './types.js';
export * from './bwrap-runner.js';
export * from './self-check.js';
// `DirectRunner`는 내보내지 않는다(통합·E2E 시험이 파일을 직접 import). 운영 선택 경로는 bwrap뿐이다.

/** 운영에서 쓰는 러너. 설정으로 샌드박스를 끄는 경로는 없다(SEC-17). */
export function createSandboxRunner(opts: BwrapRunnerOptions = {}): SandboxRunner {
  return new BwrapRunner(opts);
}
