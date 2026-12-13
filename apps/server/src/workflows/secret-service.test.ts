import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { makeKit } from '../../test/harness/queue-kit.js';
import { SecretService } from './secret-service.js';

async function scene(env: Record<string, string> = {}) {
  const k = await makeKit();
  const project = k.project();
  const svc = new SecretService({
    repo: k.repo,
    masterKey: randomBytes(32),
    env: env as never,
  });
  return { k, project, svc, actor: { userId: null, ip: null } };
}

describe('SecretService 분기', () => {
  it('목록: 전역 env·프로젝트·env 관리 서비스 계정', async () => {
    const s = await scene({ PLAY_SERVICE_ACCOUNT_FILE: '/x/sa.json', SLACK_BOT_TOKEN: 'x' });
    expect(s.svc.listGlobal().find((g) => g.name === 'SLACK_BOT_TOKEN')?.configured).toBe(true);
    expect(s.svc.listGlobal().find((g) => g.name === 'SLACK_WEBHOOK_URL')?.storage).toBeNull();
    const list = s.svc.listProject(s.project);
    expect(list.find((x) => x.name === 'play_service_account')).toMatchObject({
      configured: true,
      storage: 'file',
    });
    expect(list.find((x) => x.name === 'android_key_alias')?.configured).toBe(false);
  });
  it('삭제: env 관리 값은 거부, DB 값은 삭제', async () => {
    const s = await scene({ PLAY_SERVICE_ACCOUNT_FILE: '/x/sa.json' });
    expect(() => s.svc.delete(s.project, 'play_service_account', s.actor)).toThrow();
    const json = JSON.stringify({ client_email: 'a@b', private_key: 'k' });
    s.svc.put(s.project, 'play_service_account', json, s.actor);
    s.svc.delete(s.project, 'play_service_account', s.actor);
    expect(() => s.svc.delete(s.project, 'bogus', s.actor)).toThrow();
  });
  it('저장 검증: 크기·서비스 계정 JSON·키스토어·빈 값', async () => {
    const s = await scene();
    const put = (n: string, v: Buffer | string) => () => s.svc.put(s.project, n, v, s.actor);
    expect(put('android_key_alias', '')).toThrow();
    expect(put('android_key_alias', Buffer.alloc(1024 * 1024 + 1, 'a'))).toThrow();
    expect(put('play_service_account', 'not json')).toThrow();
    expect(put('play_service_account', '{"client_email":"a"}')).toThrow();
    expect(put('android_keystore', Buffer.from([1, 2, 3, 4, 5]))).toThrow();
    expect(put('android_keystore', Buffer.from([1]))).toThrow();
    expect(put('android_key_alias', '   ')).toThrow();
    expect(put('android_keystore', Buffer.from([0xfe, 0xed, 0xfe, 0xed, 0]))).not.toThrow();
    expect(put('android_keystore', Buffer.from([0x30, 0x82]))).not.toThrow();
    expect(put('android_key_alias', 'alias')).not.toThrow();
  });
  it('복호화: 없으면 null, 있으면 원문', async () => {
    const s = await scene();
    expect(s.svc.reveal(s.project, 'android_key_alias')).toBeNull();
    s.svc.put(s.project, 'android_key_alias', 'my-alias', s.actor);
    expect(s.svc.reveal(s.project, 'android_key_alias')).toBe('my-alias');
  });
});
