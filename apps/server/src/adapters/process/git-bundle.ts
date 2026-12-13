import { execFile } from 'node:child_process';

// 14 7.1절: GitHub에 없는 것(원격 없는 프로젝트, 미push 브랜치)은 `git bundle create --all`로 보관한다.
// 셸 없이 인자 배열로 실행한다. 시험은 FakeGitBundler로 바꾼다.

export interface GitBundler {
  create(repoPath: string, outFile: string): Promise<void>;
}

export class ExecGitBundler implements GitBundler {
  create(repoPath: string, outFile: string): Promise<void> {
    return new Promise((resolve, reject) => {
      execFile(
        'git',
        ['-C', repoPath, 'bundle', 'create', outFile, '--all'],
        { timeout: 600_000, windowsHide: true },
        (err, _out, stderr) => {
          if (err) reject(new Error(`git bundle 실패: ${String(stderr).trim() || err.message}`));
          else resolve();
        },
      );
    });
  }
}
