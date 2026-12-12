import { describe, expect, it } from 'vitest';
import { isServerControlCommand, isSystemLockedSetting } from './system-project.js';

describe('기본 프로젝트 규칙(03 8.2절)', () => {
  it('고정 키: git.defaultBranch·git.mergeMode·exclusiveTests·deploy.*', () => {
    for (const k of [
      'git.defaultBranch',
      'git.mergeMode',
      'exclusiveTests',
      'deploy.target',
      'deploy.track',
    ]) {
      expect(isSystemLockedSetting(k)).toBe(true);
    }
    expect(isSystemLockedSetting('maxRetries')).toBe(false);
  });

  it('서버를 재시작·중지하는 명령만 거부 대상이다', () => {
    expect(isServerControlCommand('sudo systemctl restart devserver')).toBe(true);
    expect(isServerControlCommand('npm test && systemctl stop devserver.service')).toBe(true);
    expect(isServerControlCommand('npm test')).toBe(false);
    expect(isServerControlCommand('systemctl status nginx')).toBe(false);
  });
});
