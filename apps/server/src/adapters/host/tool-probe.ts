import { execFile } from 'node:child_process';

// 12 11.3절 `SystemStatus.tools`: 도구(`git`·`gh`·`claude`·`bwrap`·`node`) 설치·버전 확인. 셸 없이 인자 배열로 실행한다.

export interface ToolStatus {
  name: string;
  ok: boolean;
  version: string | null;
  message: string | null;
}

export interface ToolProbe {
  check(): Promise<ToolStatus[]>;
}

const TOOLS: { name: string; cmd: string; args: string[] }[] = [
  { name: 'node', cmd: process.execPath, args: ['--version'] },
  { name: 'git', cmd: 'git', args: ['--version'] },
  { name: 'gh', cmd: 'gh', args: ['--version'] },
  { name: 'claude', cmd: 'claude', args: ['--version'] },
  { name: 'bwrap', cmd: 'bwrap', args: ['--version'] },
];

function run(cmd: string, args: string[]): Promise<ToolStatus['version'] | Error> {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: 5000, windowsHide: true }, (err, stdout) => {
      if (err) resolve(err);
      else resolve((stdout.split('\n')[0] ?? '').trim() || null);
    });
  });
}

export class SystemToolProbe implements ToolProbe {
  async check(): Promise<ToolStatus[]> {
    return Promise.all(
      TOOLS.map(async (t) => {
        const r = await run(t.cmd, t.args);
        return r instanceof Error
          ? { name: t.name, ok: false, version: null, message: '실행할 수 없습니다.' }
          : { name: t.name, ok: true, version: r, message: null };
      }),
    );
  }
}

/** 시험용: 고정 결과 */
export class FakeToolProbe implements ToolProbe {
  calls = 0;
  constructor(public result: ToolStatus[]) {}
  check(): Promise<ToolStatus[]> {
    this.calls++;
    return Promise.resolve(this.result);
  }
}
