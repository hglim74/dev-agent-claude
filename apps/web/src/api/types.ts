// 이 단계에서 쓰는 API 응답 모양(12절). 이후 화면 단계에서 필요한 만큼 늘린다.

export interface SessionUser {
  id: string;
  username: string;
  role: 'admin';
}

export interface SessionInfo {
  user: SessionUser;
  csrfToken: string;
  /** 재인증 유효 시각(ms epoch). 없으면 null */
  reauthUntil: number | null;
}

export interface LoginChallenge {
  next: 'totp' | 'totp_enroll';
  challengeToken: string;
  expiresAt: number;
}

export interface TotpEnrollment {
  secret: string;
  otpauthUri: string;
}

export interface TotpVerifyResult {
  user: SessionUser;
  csrfToken: string;
  recoveryCodes: string[] | null;
}

export interface ProjectSummary {
  id: string;
  slug: string;
  name: string;
  status?: string;
  isSystem?: boolean;
}

export interface InboxSummary {
  count: number;
}

export interface NotificationsSummary {
  unreadCount: number;
}

export interface SystemStatus {
  dispatchPaused: boolean;
  aiBlocked: { reason: string; since: number } | null;
  limit: { resumeAt: number; detectedAt: number } | null;
  resourcePaused: number;
  disk: { freeBytes: number; blocked: boolean };
  /** 운영 반영 중이면 true(21절). 서버가 보내지 않으면 undefined */
  applying?: boolean;
}
