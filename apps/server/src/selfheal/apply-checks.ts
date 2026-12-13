import fs from 'node:fs';
import path from 'node:path';
import type { GitCli } from '../adapters/git/index.js';
import type { Spawner } from '../adapters/process/spawn.js';
import type { CommandResult } from './apply-judge.js';
import type { ApplyChecks } from './apply-service.js';

// 21 7.1절 AA-8: `M`에서 verifyCommand·testCommand·buildCommand가 모두 종료 코드 0인지 확인한다.
// 운영 저장소를 건드리지 않도록 `<dataRoot>/update/check/<sha>`에 분리된 worktree를 만들고 끝나면 지운다.

const DEFAULT_TIMEOUT_MS = 15 * 60_000;
const SAFE_ENV_KEYS = ['PATH', 'HOME', 'LANG', 'LC_ALL', 'TMPDIR', 'NODE_OPTIONS'];

export function makeChecksRunner(d: {
  git: GitCli;
  spawner: Spawner;
  dataRoot: string;
  timeoutMs?: number;
}): ApplyChecks {
  const timeoutMs = d.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const env: Record<string, string> = {};
  for (const k of SAFE_ENV_KEYS) {
    const v = process.env[k];
    if (v !== undefined) env[k] = v;
  }
  env.CI = '1';

  async function exec(cwd: string, command: string): Promise<CommandResult> {
    if (command.trim() === '') return { exitCode: 'empty' };
    try {
      const proc = await d.spawner.spawn({
        command: 'bash',
        args: ['-c', command],
        cwd,
        env,
        stdin: '',
        onStdout: () => undefined,
        onStderr: () => undefined,
      });
      const timer = setTimeout(() => proc.kill('SIGKILL'), timeoutMs);
      try {
        const exit = await proc.exited;
        return { exitCode: exit.code };
      } finally {
        clearTimeout(timer);
      }
    } catch {
      return { exitCode: null };
    }
  }

  return {
    async run({ projectDir, sha, commands }) {
      const dir = path.join(d.dataRoot, 'update', 'check', sha.slice(0, 12));
      fs.mkdirSync(path.dirname(dir), { recursive: true, mode: 0o700 });
      try {
        await d.git.run(projectDir, ['worktree', 'add', '--detach', '--force', dir, sha]);
      } catch {
        return {
          verify: { exitCode: null },
          test: { exitCode: null },
          build: { exitCode: null },
        };
      }
      try {
        // 앞 명령이 실패해도 판정 코멘트에 모두 보이도록 세 명령을 모두 실행한다.
        const verify = await exec(dir, commands.verify);
        const test = await exec(dir, commands.test);
        const build = await exec(dir, commands.build);
        return { verify, test, build };
      } finally {
        await d.git.run(projectDir, ['worktree', 'remove', '--force', dir], { allowFailure: true });
        fs.rmSync(dir, { recursive: true, force: true });
        await d.git.run(projectDir, ['worktree', 'prune'], { allowFailure: true });
      }
    },
  };
}
