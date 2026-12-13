import { execFile } from 'node:child_process';

// 10 5.2절: 산출물 검사 도구(`jarsigner`·`keytool`·`java -jar bundletool`) 실행 어댑터.
// 셸을 거치지 않고 인자 배열로만 실행한다. 시험은 `FakeToolRunner`로 바꾼다.

export interface ToolResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

export interface ToolRunner {
  run(command: string, args: readonly string[], opts?: { cwd?: string }): Promise<ToolResult>;
}

export class ExecFileToolRunner implements ToolRunner {
  constructor(private readonly timeoutMs = 120_000) {}

  run(command: string, args: readonly string[], opts: { cwd?: string } = {}): Promise<ToolResult> {
    return new Promise((resolve) => {
      execFile(
        command,
        [...args],
        {
          ...(opts.cwd ? { cwd: opts.cwd } : {}),
          timeout: this.timeoutMs,
          maxBuffer: 16 * 1024 * 1024,
          encoding: 'utf8',
        },
        (err, stdout, stderr) => {
          const code =
            err === null
              ? 0
              : typeof (err as NodeJS.ErrnoException & { code?: unknown }).code === 'number'
                ? (err as { code: number }).code
                : null;
          resolve({
            code,
            stdout,
            stderr: err && code === null ? `${stderr}${err.message}` : stderr,
          });
        },
      );
    });
  }
}

/** 시험용: 호출 규칙(앞에서부터 처음 맞는 것)으로 결과를 돌려준다. */
export class FakeToolRunner implements ToolRunner {
  readonly calls: { command: string; args: readonly string[] }[] = [];
  constructor(
    private readonly rules: {
      match: (command: string, args: readonly string[]) => boolean;
      result: ToolResult;
    }[],
  ) {}

  run(command: string, args: readonly string[]): Promise<ToolResult> {
    this.calls.push({ command, args });
    const r = this.rules.find((x) => x.match(command, args));
    return Promise.resolve(r ? r.result : { code: 127, stdout: '', stderr: 'not found' });
  }
}
