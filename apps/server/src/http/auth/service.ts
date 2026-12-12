import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import type { Clock } from '../../adapters/host/clock.js';
import {
  decryptSecretToString,
  encryptSecret,
  type SecretBinding,
} from '../../config/secrets/crypto.js';
import {
  appendAudit,
  countUsers,
  deleteGlobalDbSecret,
  deleteServerState,
  deleteServerStateByPrefix,
  findSessionByTokenHash,
  findUserByUsername,
  getGlobalDbSecret,
  getServerState,
  getSession,
  getUser,
  globalDbSecretId,
  insertSession,
  listActiveSessions,
  putGlobalDbSecret,
  revokeSession,
  revokeUserSessions,
  setServerState,
  setSessionReauth,
  touchSession,
  updateUserPassword,
  type RepoDeps,
  type UserRow,
} from '../../db/repos/index.js';
import { ApiError } from '../errors.js';
import { assertCsrf, csrfTokenFor } from '../security/csrf.js';
import { secretNames, stateKeys } from './account.js';
import { hashPassword, passwordWeakness, verifyPassword } from './password.js';
import { generateTotpSecret, matchTotp, otpauthUri } from './totp.js';

// 11 3절(SEC-1~8)·12 3절. 암호 확인 → 5분짜리 challenge → TOTP 확인 → 세션.
// 로그인 실패 횟수·기기 쿠키·사용한 TOTP 구간·challenge 해시는 `server_state`(07 3.1절)에 둔다.

export const SESSION_COOKIE = '__Host-ds_session';
export const DEVICE_COOKIE = '__Host-ds_device';
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
export const SESSION_IDLE_MS = 7 * DAY;
export const SESSION_MAX_MS = 30 * DAY;
export const DEVICE_COOKIE_MS = 90 * DAY;
export const CHALLENGE_TTL_MS = 5 * MINUTE;
export const REAUTH_TTL_MS = 10 * MINUTE;
export const FAIL_WINDOW_MS = 15 * MINUTE;
export const LOCK_MS = 15 * MINUTE;
export const IP_FAIL_LIMIT = 10;
export const USER_FAIL_LIMIT = 5;
export const RATE_LIMIT_PER_MIN = 600;
export const RECOVERY_CODE_COUNT = 10;
const RECOVERY_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';
const KEY_VERSION = 1;

export interface SecurityEvent {
  kind: 'lockout' | 'ip_block' | 'new_device';
  username: string | null;
  ip: string | null;
  at: number;
}

export interface AuthOptions {
  masterKey: Buffer;
  /** CSRF HMAC·복구 코드 해시 키(`SESSION_SECRET`) */
  sessionSecret: Buffer;
  /** SEC-6: 계정 잠금·새 기기 로그인 알림(웹 푸시·Slack은 알림 단계가 연결한다) */
  notify?: (e: SecurityEvent) => void;
}

export interface SessionContext {
  id: string;
  userId: string;
  /** 이 요청에서 읽은 사용자 행 */
  user: UserRow;
  createdAt: number;
  reauthAt: number | null;
}

export type VerifyInput = { challengeToken: string; deviceToken?: string } & (
  { code: string; recoveryCode?: undefined } | { recoveryCode: string; code?: undefined }
);

/** `?` 앞의 경로만 */
export function pathOf(url: string): string {
  const i = url.indexOf('?');
  return i < 0 ? url : url.slice(0, i);
}

export interface LoginResult {
  next: 'totp' | 'totp_enroll';
  challengeToken: string;
  expiresAt: number;
}

export interface VerifyResult {
  user: { id: string; username: string; role: 'admin' };
  csrfToken: string;
  recoveryCodes: string[] | null;
  sessionToken: string;
  sessionMaxAgeS: number;
  /** 새로 발급한 기기 쿠키(이미 유효한 기기면 null) */
  deviceToken: string | null;
}

interface Challenge {
  userId: string;
  next: 'totp' | 'totp_enroll';
  expiresAt: number;
  pending?: { nonce: string; ciphertext: string };
}

interface IpFail {
  count: number;
  windowStart: number;
  blockedUntil: number;
}

interface UserFail {
  count: number;
  lockedUntil: number;
}

const sha256 = (s: string): string => createHash('sha256').update(s).digest('hex');
const newToken = (): string => randomBytes(32).toString('base64url');

function loginFailed(): ApiError {
  return new ApiError('login_failed', '로그인할 수 없습니다.');
}

function publicUser(u: UserRow): VerifyResult['user'] {
  return { id: u.id, username: u.username, role: 'admin' };
}

export class AuthService {
  private readonly rate = new Map<string, { windowStart: number; count: number }>();
  private haveUsers = false;
  private dummyHash: Promise<string> | null = null;

  constructor(
    private readonly repo: RepoDeps,
    private readonly clock: Clock,
    private readonly opt: AuthOptions,
  ) {}

  // ---- 설정·감사 ----

  /** SEC-1: 계정이 없으면 로그인을 포함한 모든 `/api/v1` 요청이 503 `setup_required`. */
  assertSetup(): void {
    if (this.haveUsers) return;
    if (countUsers(this.repo) > 0) {
      this.haveUsers = true;
      return;
    }
    throw new ApiError(
      'setup_required',
      '관리자 계정이 없습니다. 호스트 터미널에서 계정을 만드세요.',
      {
        details: [{ path: 'command', message: 'devserver admin create' }],
      },
    );
  }

  audit(
    action: string,
    result: 'success' | 'failure' | 'denied',
    o: {
      userId?: string | null;
      ip: string | null;
      targetType?: string;
      targetId?: string | null;
      before?: unknown;
      after?: unknown;
    },
  ): void {
    appendAudit(this.repo, {
      actorType: o.userId ? 'admin' : 'anonymous',
      actorId: o.userId ?? null,
      action,
      targetType: o.targetType ?? 'user',
      targetId: o.targetId ?? o.userId ?? null,
      before: o.before,
      after: o.after,
      result,
      ip: o.ip,
    });
  }

  // ---- 실패 횟수·차단 ----

  private ipFail(ip: string): IpFail {
    return (
      getServerState<IpFail>(this.repo, stateKeys.failIp(ip))?.value ?? {
        count: 0,
        windowStart: 0,
        blockedUntil: 0,
      }
    );
  }

  assertNotBlocked(ip: string): void {
    const f = this.ipFail(ip);
    const now = this.clock.now();
    if (f.blockedUntil > now) {
      throw new ApiError('login_blocked', '로그인 시도가 너무 많습니다. 잠시 후 다시 시도하세요.', {
        headers: { 'Retry-After': String(Math.ceil((f.blockedUntil - now) / 1000)) },
      });
    }
  }

  private userFail(userId: string): UserFail {
    return (
      getServerState<UserFail>(this.repo, stateKeys.failUser(userId))?.value ?? {
        count: 0,
        lockedUntil: 0,
      }
    );
  }

  private isLocked(userId: string): boolean {
    return this.userFail(userId).lockedUntil > this.clock.now();
  }

  private async deviceValid(userId: string, deviceToken: string | undefined): Promise<boolean> {
    if (deviceToken === undefined || deviceToken === '') return false;
    const d = getServerState<{ userId: string; expiresAt: number }>(
      this.repo,
      stateKeys.device(sha256(deviceToken)),
    )?.value;
    return d !== undefined && d.userId === userId && d.expiresAt > this.clock.now();
  }

  /** SEC-5: 암호·TOTP·복구 코드 실패를 센다. IP 10회/15분 → 15분 차단, 계정 연속 5회 → 15분 잠금. */
  private recordFailure(ip: string, user: UserRow | undefined, why: string): void {
    const now = this.clock.now();
    const f = this.ipFail(ip);
    const fresh = now - f.windowStart > FAIL_WINDOW_MS;
    const next: IpFail = {
      count: (fresh ? 0 : f.count) + 1,
      windowStart: fresh ? now : f.windowStart,
      blockedUntil: f.blockedUntil,
    };
    if (next.count >= IP_FAIL_LIMIT) {
      next.blockedUntil = now + LOCK_MS;
      next.count = 0;
      this.audit('auth.lockout', 'denied', {
        ip,
        targetType: 'ip',
        targetId: ip,
        after: { scope: 'ip' },
      });
      this.opt.notify?.({ kind: 'ip_block', username: user?.username ?? null, ip, at: now });
    }
    setServerState(this.repo, stateKeys.failIp(ip), next);

    if (user) {
      const u = this.userFail(user.id);
      const wasLocked = u.lockedUntil > now;
      const nu: UserFail = { count: u.count + 1, lockedUntil: u.lockedUntil };
      if (nu.count >= USER_FAIL_LIMIT) {
        nu.lockedUntil = now + LOCK_MS;
        nu.count = 0;
        if (!wasLocked) {
          this.audit('auth.lockout', 'denied', { userId: user.id, ip, after: { scope: 'user' } });
          this.opt.notify?.({ kind: 'lockout', username: user.username, ip, at: now });
        }
      }
      setServerState(this.repo, stateKeys.failUser(user.id), nu);
    }
    this.audit('auth.login', 'failure', { userId: user?.id ?? null, ip, after: { stage: why } });
  }

  // ---- 비밀값 보관 ----

  private binding(id: string, name: string): SecretBinding {
    return { id, name, projectId: null, keyVersion: KEY_VERSION };
  }

  private putSecret(name: string, plaintext: string): void {
    const id = globalDbSecretId(this.repo, name);
    const enc = encryptSecret(this.opt.masterKey, this.binding(id, name), plaintext);
    putGlobalDbSecret(this.repo, { id, name, ...enc });
  }

  private getSecret(name: string): string | undefined {
    const row = getGlobalDbSecret(this.repo, name);
    if (!row) return undefined;
    return decryptSecretToString(this.opt.masterKey, this.binding(row.id, name), row);
  }

  isEnrolled(userId: string): boolean {
    return getGlobalDbSecret(this.repo, secretNames.totp(userId)) !== undefined;
  }

  private lastTotpStep(userId: string): number | null {
    return (
      getServerState<{ step: number }>(this.repo, stateKeys.totpUsed(userId))?.value.step ?? null
    );
  }

  /** TOTP 코드를 확인하고 맞으면 그 구간을 "사용함"으로 기록한다(동기: 확인과 기록 사이에 끼어들 수 없다). */
  private consumeTotp(userId: string, secret: string, code: string): boolean {
    const step = matchTotp(secret, code, this.clock.now(), this.lastTotpStep(userId));
    if (step === null) return false;
    setServerState(this.repo, stateKeys.totpUsed(userId), { step });
    return true;
  }

  private recoveryHash(code: string): string {
    const norm = code.toLowerCase().replace(/[^a-z0-9]/g, '');
    return createHmac('sha256', this.opt.sessionSecret).update(`recovery:${norm}`).digest('hex');
  }

  private issueRecoveryCodes(userId: string): string[] {
    const codes: string[] = [];
    for (let i = 0; i < RECOVERY_CODE_COUNT; i += 1) {
      const bytes = randomBytes(10);
      let s = '';
      for (const b of bytes) s += RECOVERY_ALPHABET[b % RECOVERY_ALPHABET.length];
      codes.push(`${s.slice(0, 5)}-${s.slice(5)}`);
    }
    this.putSecret(
      secretNames.recovery(userId),
      JSON.stringify(codes.map((c) => this.recoveryHash(c))),
    );
    return codes;
  }

  private consumeRecoveryCode(userId: string, code: string): boolean {
    const raw = this.getSecret(secretNames.recovery(userId));
    if (raw === undefined) return false;
    const hashes = JSON.parse(raw) as string[];
    const want = Buffer.from(this.recoveryHash(code));
    let idx = -1;
    hashes.forEach((h, i) => {
      const hb = Buffer.from(h);
      if (hb.length === want.length && timingSafeEqual(hb, want) && idx < 0) idx = i;
    });
    if (idx < 0) return false;
    hashes.splice(idx, 1);
    this.putSecret(secretNames.recovery(userId), JSON.stringify(hashes));
    return true;
  }

  // ---- 로그인 ----

  private async dummyVerify(pw: string): Promise<void> {
    this.dummyHash ??= hashPassword(randomBytes(16).toString('hex'));
    await verifyPassword(await this.dummyHash, pw);
  }

  async login(
    input: { username: string; password: string; deviceToken?: string },
    ip: string,
  ): Promise<LoginResult> {
    this.assertSetup();
    this.assertNotBlocked(ip);
    const user = findUserByUsername(this.repo, input.username);
    let ok = false;
    if (user && user.disabledAt === null) {
      ok = await verifyPassword(user.passwordHash, input.password);
    } else {
      await this.dummyVerify(input.password);
    }
    const known = user && user.disabledAt === null ? user : undefined;
    if (
      known &&
      ok &&
      this.isLocked(known.id) &&
      !(await this.deviceValid(known.id, input.deviceToken))
    ) {
      // 잠긴 계정은 올바른 암호여도 새 기기에서 거부한다. 계정 횟수는 더하지 않고 IP만 센다.
      this.recordFailure(ip, undefined, 'locked');
      throw loginFailed();
    }
    if (!known || !ok) {
      this.recordFailure(ip, known, 'password');
      throw loginFailed();
    }
    deleteServerStateByPrefix(
      this.repo,
      stateKeys.challengePrefix,
      this.clock.now() - CHALLENGE_TTL_MS,
    );
    const token = newToken();
    const expiresAt = this.clock.now() + CHALLENGE_TTL_MS;
    const next = this.isEnrolled(known.id) ? 'totp' : 'totp_enroll';
    setServerState(this.repo, stateKeys.challenge(sha256(token)), {
      userId: known.id,
      next,
      expiresAt,
    } satisfies Challenge);
    return { next, challengeToken: token, expiresAt };
  }

  private loadChallenge(token: string): { key: string; hash: string; ch: Challenge } {
    const hash = sha256(token);
    const key = stateKeys.challenge(hash);
    const ch = getServerState<Challenge>(this.repo, key)?.value;
    if (!ch || ch.expiresAt <= this.clock.now()) {
      if (ch) deleteServerState(this.repo, key);
      throw new ApiError(
        'challenge_expired',
        '로그인 시간이 만료되었습니다. 처음부터 다시 시도하세요.',
      );
    }
    return { key, hash, ch };
  }

  private pendingBinding(hash: string): SecretBinding {
    return this.binding(`challenge:${hash}`, 'totp_pending');
  }

  async enroll(
    challengeToken: string,
    ip: string,
  ): Promise<{ secret: string; otpauthUri: string }> {
    this.assertSetup();
    this.assertNotBlocked(ip);
    const { key, hash, ch } = this.loadChallenge(challengeToken);
    if (ch.next !== 'totp_enroll') {
      throw new ApiError('totp_already_enrolled', '이미 2단계 인증이 등록되어 있습니다.');
    }
    const user = getUser(this.repo, ch.userId);
    if (!user) throw new ApiError('challenge_expired', '로그인 시간이 만료되었습니다.');
    let secret: string;
    if (ch.pending) {
      secret = decryptSecretToString(this.opt.masterKey, this.pendingBinding(hash), {
        nonce: Buffer.from(ch.pending.nonce, 'base64'),
        ciphertext: Buffer.from(ch.pending.ciphertext, 'base64'),
      });
    } else {
      secret = generateTotpSecret();
      const enc = encryptSecret(this.opt.masterKey, this.pendingBinding(hash), secret);
      setServerState(this.repo, key, {
        ...ch,
        pending: {
          nonce: enc.nonce.toString('base64'),
          ciphertext: enc.ciphertext.toString('base64'),
        },
      } satisfies Challenge);
    }
    return { secret, otpauthUri: otpauthUri(secret, user.username) };
  }

  async verify(
    input: VerifyInput,
    ip: string,
    userAgent: string | undefined,
  ): Promise<VerifyResult> {
    this.assertSetup();
    this.assertNotBlocked(ip);
    const { key, hash, ch } = this.loadChallenge(input.challengeToken);
    const user = getUser(this.repo, ch.userId);
    if (!user || user.disabledAt !== null) {
      deleteServerState(this.repo, key);
      throw new ApiError('challenge_expired', '로그인 시간이 만료되었습니다.');
    }
    const device = await this.deviceValid(user.id, input.deviceToken);
    if (this.isLocked(user.id) && !device) {
      this.recordFailure(ip, undefined, 'locked');
      throw loginFailed();
    }

    let recoveryCodes: string[] | null = null;
    let usedRecovery = false;
    if (ch.next === 'totp_enroll') {
      if (!ch.pending || input.recoveryCode !== undefined) {
        this.recordFailure(ip, user, 'totp');
        throw loginFailed();
      }
      const secret = decryptSecretToString(this.opt.masterKey, this.pendingBinding(hash), {
        nonce: Buffer.from(ch.pending.nonce, 'base64'),
        ciphertext: Buffer.from(ch.pending.ciphertext, 'base64'),
      });
      if (!this.consumeTotp(user.id, secret, input.code)) {
        this.recordFailure(ip, user, 'totp');
        throw loginFailed();
      }
      this.putSecret(secretNames.totp(user.id), secret);
      recoveryCodes = this.issueRecoveryCodes(user.id);
    } else {
      let ok = false;
      if (input.recoveryCode !== undefined) {
        ok = this.consumeRecoveryCode(user.id, input.recoveryCode);
        usedRecovery = ok;
      } else {
        const secret = this.getSecret(secretNames.totp(user.id));
        ok = secret !== undefined && this.consumeTotp(user.id, secret, input.code);
      }
      if (!ok) {
        this.recordFailure(ip, user, input.recoveryCode !== undefined ? 'recovery' : 'totp');
        throw loginFailed();
      }
    }

    deleteServerState(this.repo, key);
    deleteServerState(this.repo, stateKeys.failUser(user.id));
    const now = this.clock.now();
    const sessionToken = newToken();
    const session = insertSession(this.repo, {
      userId: user.id,
      tokenHash: sha256(sessionToken),
      userAgent: userAgent ? userAgent.slice(0, 300) : null,
      ip,
      expiresAt: now + SESSION_MAX_MS,
    });
    let deviceToken: string | null = null;
    if (!device) {
      deviceToken = newToken();
      setServerState(this.repo, stateKeys.device(sha256(deviceToken)), {
        userId: user.id,
        expiresAt: now + DEVICE_COOKIE_MS,
      });
      this.opt.notify?.({ kind: 'new_device', username: user.username, ip, at: now });
    }
    if (usedRecovery) this.audit('auth.recovery_code_use', 'success', { userId: user.id, ip });
    this.audit('auth.login', 'success', {
      userId: user.id,
      ip,
      targetType: 'session',
      targetId: session.id,
      after: { newDevice: !device },
    });
    return {
      user: publicUser(user),
      csrfToken: csrfTokenFor(this.opt.sessionSecret, session.id),
      recoveryCodes,
      sessionToken,
      sessionMaxAgeS: SESSION_MAX_MS / 1000,
      deviceToken,
    };
  }

  // ---- 세션 ----

  /** SEC-3: 폐기·만료(유휴 7일, 최대 30일)·비활성 계정이면 401. */
  authenticate(token: string | undefined): SessionContext {
    if (token === undefined || token === '')
      throw new ApiError('unauthenticated', '로그인이 필요합니다.');
    const s = findSessionByTokenHash(this.repo, sha256(token));
    const now = this.clock.now();
    if (!s || s.revokedAt !== null || s.expiresAt <= now || s.lastSeenAt + SESSION_IDLE_MS <= now) {
      throw new ApiError('unauthenticated', '로그인이 필요합니다.');
    }
    const user = getUser(this.repo, s.userId);
    if (!user || user.disabledAt !== null)
      throw new ApiError('unauthenticated', '로그인이 필요합니다.');
    if (now - s.lastSeenAt >= MINUTE) touchSession(this.repo, s.id, now);
    return { id: s.id, userId: s.userId, user, createdAt: s.createdAt, reauthAt: s.reauthAt };
  }

  /** 세션 ID가 아직 유효한지(열려 있는 SSE 연결을 끊을 때 쓴다). */
  isSessionActive(sessionId: string): boolean {
    const s = getSession(this.repo, sessionId);
    const now = this.clock.now();
    return !!s && s.revokedAt === null && s.expiresAt > now && s.lastSeenAt + SESSION_IDLE_MS > now;
  }

  /** SEC-11: 세션당 분당 600회. */
  rateLimit(sessionId: string): void {
    const now = this.clock.now();
    const w = this.rate.get(sessionId);
    if (!w || now - w.windowStart >= MINUTE) {
      this.rate.set(sessionId, { windowStart: now, count: 1 });
      return;
    }
    w.count += 1;
    if (w.count > RATE_LIMIT_PER_MIN) {
      throw new ApiError('rate_limited', '요청이 너무 많습니다. 잠시 후 다시 시도하세요.', {
        headers: {
          'Retry-After': String(Math.max(1, Math.ceil((w.windowStart + MINUTE - now) / 1000))),
        },
      });
    }
  }

  csrfToken(sessionId: string): string {
    return csrfTokenFor(this.opt.sessionSecret, sessionId);
  }

  assertCsrf(session: SessionContext, request: FastifyRequest): void {
    assertCsrf(this.opt.sessionSecret, session.id, request);
  }

  reauthUntil(reauthAt: number | null): number | null {
    if (reauthAt === null) return null;
    const until = reauthAt + REAUTH_TTL_MS;
    return until > this.clock.now() ? until : null;
  }

  /** SEC-8: 최근 10분 안에 재인증한 세션만 통과. 아니면 거부를 감사 로그에 남기고 403. */
  assertReauth(session: SessionContext, request: FastifyRequest, ip: string): void {
    if (this.reauthUntil(session.reauthAt) === null) {
      this.audit('request.reauth_denied', 'denied', {
        userId: session.userId,
        ip,
        targetType: 'request',
        targetId: `${request.method} ${pathOf(request.url)}`,
      });
      throw new ApiError(
        'reauth_required',
        '이 동작은 암호와 2단계 인증 코드를 다시 확인해야 합니다.',
      );
    }
  }

  async reauth(
    session: SessionContext,
    input: { password: string; code: string },
    ip: string,
  ): Promise<{ reauthUntil: number }> {
    this.assertNotBlocked(ip);
    const { user } = session;
    const okPw = await verifyPassword(user.passwordHash, input.password);
    const secret = this.getSecret(secretNames.totp(user.id));
    const okCode = okPw && secret !== undefined && this.consumeTotp(user.id, secret, input.code);
    if (!okPw || !okCode) {
      this.recordFailure(ip, user, 'reauth');
      this.audit('auth.reauth', 'failure', {
        userId: user.id,
        ip,
        targetType: 'session',
        targetId: session.id,
      });
      throw new ApiError('reauth_failed', '재인증할 수 없습니다.');
    }
    const now = this.clock.now();
    setSessionReauth(this.repo, session.id, now);
    this.audit('auth.reauth', 'success', {
      userId: user.id,
      ip,
      targetType: 'session',
      targetId: session.id,
    });
    return { reauthUntil: now + REAUTH_TTL_MS };
  }

  logout(session: SessionContext, ip: string): void {
    revokeSession(this.repo, session.userId, session.id);
    this.audit('auth.logout', 'success', {
      userId: session.userId,
      ip,
      targetType: 'session',
      targetId: session.id,
    });
  }

  listSessions(session: SessionContext) {
    return listActiveSessions(this.repo, session.userId, this.clock.now(), SESSION_IDLE_MS).map(
      (s) => ({
        id: s.id,
        userAgent: s.userAgent,
        ip: s.ip,
        createdAt: s.createdAt,
        lastSeenAt: s.lastSeenAt,
        expiresAt: Math.min(s.expiresAt, s.lastSeenAt + SESSION_IDLE_MS),
        current: s.id === session.id,
      }),
    );
  }

  revokeById(session: SessionContext, id: string, ip: string): boolean {
    const ok = revokeSession(this.repo, session.userId, id);
    if (ok) {
      this.audit('auth.session_revoke', 'success', {
        userId: session.userId,
        ip,
        targetType: 'session',
        targetId: id,
      });
    }
    return ok;
  }

  revokeScope(session: SessionContext, scope: 'others' | 'all', ip: string): number {
    const n = revokeUserSessions(
      this.repo,
      session.userId,
      scope === 'others' ? session.id : undefined,
    );
    this.audit('auth.session_revoke', 'success', {
      userId: session.userId,
      ip,
      targetType: 'session',
      targetId: null,
      after: { scope, count: n },
    });
    return n;
  }

  // ---- 재인증이 필요한 계정 변경 ----

  async changePassword(session: SessionContext, newPassword: string, ip: string): Promise<void> {
    const { user } = session;
    const weak = passwordWeakness(newPassword, user.username);
    if (weak) {
      this.audit('auth.password_change', 'failure', { userId: user.id, ip });
      throw new ApiError('weak_password', weak, {
        details: [{ path: 'newPassword', message: weak }],
      });
    }
    updateUserPassword(this.repo, user.id, await hashPassword(newPassword));
    const n = revokeUserSessions(this.repo, user.id, session.id);
    this.audit('auth.password_change', 'success', {
      userId: user.id,
      ip,
      after: { revokedSessions: n },
    });
  }

  /** 새 TOTP 비밀키를 만들되 확인(`confirmTotp`)하기 전까지 기존 값을 유지한다. */
  startTotpReset(session: SessionContext): { secret: string; otpauthUri: string } {
    const { user } = session;
    const secret = generateTotpSecret();
    this.putSecret(secretNames.totpPending(user.id), secret);
    return { secret, otpauthUri: otpauthUri(secret, user.username) };
  }

  confirmTotp(session: SessionContext, code: string, ip: string): { recoveryCodes: string[] } {
    const { user } = session;
    const pending = this.getSecret(secretNames.totpPending(user.id));
    if (pending === undefined || !this.consumeTotp(user.id, pending, code)) {
      this.audit('auth.2fa_change', 'failure', { userId: user.id, ip });
      throw new ApiError('invalid_code', '코드가 올바르지 않습니다.');
    }
    this.putSecret(secretNames.totp(user.id), pending);
    deleteGlobalDbSecret(this.repo, secretNames.totpPending(user.id));
    const recoveryCodes = this.issueRecoveryCodes(user.id);
    const n = revokeUserSessions(this.repo, user.id, session.id);
    this.audit('auth.2fa_change', 'success', {
      userId: user.id,
      ip,
      after: { revokedSessions: n },
    });
    return { recoveryCodes };
  }

  regenerateRecoveryCodes(session: SessionContext, ip: string): { recoveryCodes: string[] } {
    const { user } = session;
    const recoveryCodes = this.issueRecoveryCodes(user.id);
    this.audit('auth.2fa_change', 'success', {
      userId: user.id,
      ip,
      after: { recoveryCodes: '변경됨' },
    });
    return { recoveryCodes };
  }
}
