import type { GitCli } from '../../adapters/git/index.js';
import type { RepoDeps } from '../../db/repos/deps.js';
import type { ProjectGitMutex } from './mutex.js';
import type { PausedWorktrees } from './paused.js';

export interface GitContext {
  git: GitCli;
  mutex: ProjectGitMutex;
  paused: PausedWorktrees;
  /** 있으면 ticket_branches·git_commits를 기록한다 */
  repo?: RepoDeps;
}
