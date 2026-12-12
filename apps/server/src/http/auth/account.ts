import {
  appendAudit,
  countUsers,
  createUser,
  deleteGlobalDbSecret,
  deleteServerState,
  deleteServerStateByPrefix,
  findUserByUsername,
  listServerStateByPrefix,
  revokeUserSessions,
  updateUserPassword,
  type RepoDeps,
  type UserRow,
} from '../../db/repos/index.js';
import { hashPassword, passwordWeakness } from './password.js';

// SEC-1·7: 계정 생성과 복구는 호스트 터미널(CLI)에서만 한다. 웹 API는 이 함수를 부르지 않는다.
// 로그인 실패 횟수·기기 쿠키 해시·사용한 TOTP 구간은 `server_state`에 둔다(07 3.1절).

export const USERNAME_PATTERN = /^[A-Za-z0-9._-]{3,64}$/;

export const stateKeys = {
  failIp: (ip: string): string => `auth.fail_ip:${ip}`,
  failUser: (userId: string): string => `auth.fail_user:${userId}`,
  totpUsed: (userId: string): string => `auth.totp_used:${userId}`,
  challengePrefix: 'auth.challenge:',
  challenge: (hash: string): string => `auth.challenge:${hash}`,
  devicePrefix: 'auth.device:',
  device: (hash: string): string => `auth.device:${hash}`,
} as const;

export const secretNames = {
  totp: (userId: string): string => `totp_secret:${userId}`,
  totpPending: (userId: string): string => `totp_pending:${userId}`,
  recovery: (userId: string): string => `totp_recovery:${userId}`,
} as const;

export class AccountError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AccountError';
  }
}

function requireUser(deps: RepoDeps, username: string): UserRow {
  const u = findUserByUsername(deps, username);
  if (!u) throw new AccountError(`사용자를 찾을 수 없습니다: ${username}`);
  return u;
}

/** 이 사용자의 기기 쿠키 해시를 모두 지운다. */
export function revokeDevices(deps: RepoDeps, userId: string): number {
  let n = 0;
  for (const r of listServerStateByPrefix<{ userId: string }>(deps, stateKeys.devicePrefix)) {
    if (r.value.userId === userId) {
      deleteServerState(deps, r.key);
      n += 1;
    }
  }
  return n;
}

function audit(deps: RepoDeps, action: string, userId: string | null, after?: unknown): void {
  appendAudit(deps, {
    actorType: 'system',
    action,
    targetType: 'user',
    targetId: userId,
    after,
    result: 'success',
  });
}

export async function createAdminAccount(
  deps: RepoDeps,
  input: { username: string; password: string },
): Promise<UserRow> {
  if (!USERNAME_PATTERN.test(input.username)) {
    throw new AccountError('사용자 이름은 영문·숫자·`.`·`_`·`-` 3~64자여야 합니다.');
  }
  if (countUsers(deps) > 0) {
    throw new AccountError(
      '이미 관리자 계정이 있습니다. 암호는 `devserver admin reset-password`로 바꿉니다.',
    );
  }
  const weak = passwordWeakness(input.password, input.username);
  if (weak) throw new AccountError(weak);
  const user = createUser(deps, {
    username: input.username,
    passwordHash: await hashPassword(input.password),
  });
  audit(deps, 'admin.create', user.id, { username: user.username });
  return user;
}

/** 모든 세션과 기기 쿠키를 폐기하고 실패 횟수를 지운다(SEC-7). */
function dropAccess(deps: RepoDeps, userId: string): void {
  revokeUserSessions(deps, userId);
  revokeDevices(deps, userId);
  deleteServerState(deps, stateKeys.failUser(userId));
}

export async function resetAdminPassword(
  deps: RepoDeps,
  input: { username: string; password: string },
): Promise<void> {
  const user = requireUser(deps, input.username);
  const weak = passwordWeakness(input.password, user.username);
  if (weak) throw new AccountError(weak);
  updateUserPassword(deps, user.id, await hashPassword(input.password));
  dropAccess(deps, user.id);
  audit(deps, 'admin.reset_password', user.id);
}

/** 2단계 인증을 초기화한다. 다음 로그인에서 다시 등록한다. */
export function resetAdminTwoFactor(deps: RepoDeps, username: string): void {
  const user = requireUser(deps, username);
  deleteGlobalDbSecret(deps, secretNames.totp(user.id));
  deleteGlobalDbSecret(deps, secretNames.totpPending(user.id));
  deleteGlobalDbSecret(deps, secretNames.recovery(user.id));
  deleteServerState(deps, stateKeys.totpUsed(user.id));
  dropAccess(deps, user.id);
  audit(deps, 'admin.reset_2fa', user.id);
}

/** 계정 잠금과 IP 차단을 모두 푼다. */
export function unlockAdmin(deps: RepoDeps, username: string): void {
  const user = requireUser(deps, username);
  deleteServerState(deps, stateKeys.failUser(user.id));
  deleteServerStateByPrefix(deps, 'auth.fail_ip:');
  audit(deps, 'admin.unlock', user.id);
}
