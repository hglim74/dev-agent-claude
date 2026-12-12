import { SandboxError } from './types.js';
import type { SandboxRunner, WrapInput, WrappedCommand } from './types.js';

// 통합·E2E 시험에서 가짜 `claude`·`git`을 샌드박스 없이 실행하기 위한 러너(17 3.3절).
// 운영 코드의 선택 경로(`createSandboxRunner`)에는 없고 `index.ts`에서도 내보내지 않는다.

export class DirectRunner implements SandboxRunner {
  readonly kind = 'direct' as const;

  constructor() {
    if (process.env.NODE_ENV === 'production') {
      throw new SandboxError('운영에서는 샌드박스 없이 실행할 수 없습니다(SEC-17).');
    }
  }

  wrap(input: WrapInput): WrappedCommand {
    return { command: input.command, args: [...input.args] };
  }
}
