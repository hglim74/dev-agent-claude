import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSandboxRunner } from './index.js';
import type { SelfCheckInput } from './self-check.js';

// 11 5.5절 자가 점검 입력 생성기. `devserver check`(CLI)와 기동 시 SandboxGate가 같이 쓴다.

export interface SandboxSelfCheckOptions {
  dataRoot: string;
  homeDir?: string;
  /** server.env·master.key가 있는 폴더(기본 `<홈>/.config/devserver`) */
  configDir?: string;
  /** 점검용 임시 폴더를 만들 위치(기본 `os.tmpdir()`) */
  tmpRoot?: string;
}

export interface BuiltSelfCheckInput {
  input: SelfCheckInput;
  /** 점검용 임시 폴더를 지운다(점검이 끝나면 반드시 부른다) */
  cleanup(): void;
}

export function buildSandboxSelfCheckInput(o: SandboxSelfCheckOptions): BuiltSelfCheckInput {
  const home = o.homeDir ?? os.homedir();
  const configDir = o.configDir ?? path.join(home, '.config', 'devserver');
  const tmp = o.tmpRoot ?? os.tmpdir();
  fs.mkdirSync(tmp, { recursive: true, mode: 0o700 });
  const work = fs.mkdtempSync(path.join(tmp, 'devserver-check-'));
  // 프로젝트 `.git`은 실제로 작업 폴더 밖에 있다. 안에 두면 뒤따르는 작업 폴더 `--bind`가 읽기 전용 마운트를 덮는다.
  const gitHolder = fs.mkdtempSync(path.join(tmp, 'devserver-check-git-'));
  const cleanup = (): void => {
    // 정리 실패가 점검 결과를 가리지 않도록 삼킨다(임시 폴더는 다음 점검 때 새로 만든다).
    for (const dir of [work, gitHolder]) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
  };
  try {
    const git = path.join(gitHolder, '.git');
    fs.mkdirSync(git);
    return {
      cleanup,
      input: {
        runner: createSandboxRunner(),
        spec: { profile: 'P-CMD', workDir: work, homeDir: home, projectGitDir: git, env: {} },
        hidden: [
          { label: 'server.env', path: path.join(configDir, 'server.env') },
          { label: 'master.key', path: path.join(configDir, 'master.key') },
          { label: '~/.ssh', path: path.join(home, '.ssh') },
          { label: 'DATA_ROOT', path: path.join(o.dataRoot, 'db') },
        ],
      },
    };
  } catch (e) {
    cleanup();
    throw e;
  }
}
