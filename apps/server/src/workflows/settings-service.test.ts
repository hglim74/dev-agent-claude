import { describe, expect, it } from 'vitest';
import { settingRequiresReauth } from './settings-service.js';

describe('설정 재인증 키(12 4.4절)', () => {
  it('명령·권한 전략·cleanup.*·selfHeal.*는 재인증, 기본 프로젝트는 commandTimeoutMinutes 추가', () => {
    expect(settingRequiresReauth('testCommand')).toBe(true);
    expect(settingRequiresReauth('cleanup.startGb')).toBe(true);
    expect(settingRequiresReauth('maxRetries')).toBe(false);
    expect(settingRequiresReauth('commandTimeoutMinutes')).toBe(false);
    expect(settingRequiresReauth('commandTimeoutMinutes', { isSystem: 1 })).toBe(true);
  });
});
