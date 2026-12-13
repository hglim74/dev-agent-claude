import {
  listApprovals,
  type ApprovalRow,
  type ReleaseRow,
  type RepoDeps,
} from '../db/repos/index.js';
import type {
  PlayErrorKind,
  PlayReleaseEntry,
  PlayReleaseStatus,
  PlayTrackName,
} from '../adapters/deploy/google-play.js';

// 10 7.2·8.3·8.4절: 배포 승인 확인(PIN-5), Play 트랙 반영 값, 오류 → 수동 단계/실패 분류.
// 순수 함수만 둔다(Play 호출·Git·전이는 `ReleaseFlow`).

export interface ReleaseApprovalTarget {
  tagCommitSha: string | null;
  versionName: string;
  artifactSha256: string | null;
}

export type ApprovalCheck = { ok: true; approval: ApprovalRow } | { ok: false; reason: string };

/**
 * 7.2절 3항: `state='approved'`이고 commit·버전·SHA-256이 일치하는 `release` 승인 행이 있어야 한다.
 * AI·코멘트·Slack·재시도·재시작은 승인 행을 만들지 못하므로 이 검사가 유일한 관문이다(APR-2).
 */
export function checkReleaseApproval(
  repo: RepoDeps,
  ticketId: string,
  target: ReleaseApprovalTarget,
): ApprovalCheck {
  const rows = listApprovals(repo, ticketId, 'release');
  const approved = rows.filter((a) => a.state === 'approved');
  if (approved.length === 0) return { ok: false, reason: '승인된 배포 승인 기록이 없습니다' };
  const match = approved.find(
    (a) =>
      a.commitSha === target.tagCommitSha &&
      (a.versionName ?? null) === target.versionName &&
      (a.artifactSha256 ?? null) === target.artifactSha256,
  );
  if (!match) {
    return {
      ok: false,
      reason: '승인한 대상(commit·버전·산출물 SHA-256)이 현재 릴리즈와 일치하지 않습니다',
    };
  }
  return { ok: true, approval: match };
}

export interface TrackValues {
  track: PlayTrackName;
  release: PlayReleaseEntry;
}

/**
 * 8.3절 "트랙 반영 값". `percent`는 `releases.config_json`의 출시 비율(0 초과 100 이하).
 * 단계적 출시는 `production`에서만 의미가 있다. 게시 전 앱(draft만 허용)은 `draft: true`로 요청한다.
 */
export function trackValues(a: {
  track: PlayTrackName;
  versionCode: number;
  versionName: string;
  percent: number | null;
  releaseNotes: Record<string, string> | null;
  draft?: boolean;
}): TrackValues {
  const staged = a.track === 'production' && a.percent !== null && a.percent < 100;
  const status: PlayReleaseStatus = a.draft ? 'draft' : staged ? 'inProgress' : 'completed';
  const release: PlayReleaseEntry = {
    name: a.versionName,
    versionCodes: [String(a.versionCode)],
    status,
    ...(status === 'inProgress' && a.percent !== null ? { userFraction: a.percent / 100 } : {}),
    ...(a.releaseNotes && Object.keys(a.releaseNotes).length > 0
      ? {
          releaseNotes: Object.entries(a.releaseNotes).map(([language, text]) => ({
            language,
            text,
          })),
        }
      : {}),
  };
  return { track: a.track, release };
}

// ───────── 수동 단계 가이드(10 10.2절 5개 절). 상세 가이드 목록·재개 조건은 Step 56. ─────────

export type ManualGuideId = 'G-APP' | 'G-KEY' | 'G-FORMS' | 'G-REVIEW' | 'G-DRAFT' | 'G-VERIFY';

export interface ManualGuide {
  guideId: ManualGuideId;
  title: string;
  instructions: string;
  verifyHint: string;
}

function guideBody(g: {
  why: string;
  todo: string;
  needs: string;
  verify: string;
  next: string;
}): string {
  return [
    '### 왜 필요한가',
    g.why,
    '### 할 일',
    g.todo,
    '### 필요한 자료',
    g.needs,
    '### 확인 방법',
    g.verify,
    '### 완료 후 다음 절차',
    g.next,
  ].join('\n');
}

const NEXT = '"완료 알림"을 누르면 서버가 Play를 다시 조회해 확인하고 배포를 이어 갑니다.';

export function manualGuide(
  id: ManualGuideId,
  ctx: { packageName: string; versionCode: number; track: string; detail?: string },
): ManualGuide {
  const d = ctx.detail ? `\n서버가 받은 응답: ${ctx.detail}` : '';
  switch (id) {
    case 'G-APP':
      return {
        guideId: id,
        title: 'Play Console에 앱 등록',
        instructions: guideBody({
          why: `Google Play에 \`${ctx.packageName}\` 앱이 없어 API로 올릴 수 없습니다(최초 등록 전).${d}`,
          todo: 'Play Console → 앱 만들기에서 같은 앱 ID로 앱을 만들고, 서비스 계정에 이 앱의 권한을 부여한 뒤 첫 번들은 콘솔에서 직접 올립니다.',
          needs: `앱 ID \`${ctx.packageName}\`, 서비스 계정 이메일, 업로드 키 인증서`,
          verify:
            'Play Console의 앱 목록에 앱이 보이고 서비스 계정이 "사용자 및 권한"에 있어야 합니다.',
          next: NEXT,
        }),
        verifyHint: '서버가 `edits.insert`가 성공하는지 확인합니다.',
      };
    case 'G-KEY':
      return {
        guideId: id,
        title: '업로드 키 인증서 확인',
        instructions: guideBody({
          why: `업로드한 번들의 서명 인증서가 Play에 등록된 업로드 키와 다릅니다.${d}`,
          todo: '등록된 업로드 키 지문을 Play Console(앱 무결성)에서 확인하고, 서버에 등록한 키 저장소와 같은지 비교합니다. 다르면 올바른 키를 등록하거나 콘솔에서 업로드 키 재설정을 요청합니다.',
          needs: '키 저장소(.jks)와 인증서 SHA-256 지문',
          verify: '서버 설정 화면의 인증서 SHA-256이 콘솔의 업로드 키 지문과 같아야 합니다.',
          next: `${NEXT} 키를 바꿨다면 릴리즈를 "다시 시작"해야 할 수 있습니다.`,
        }),
        verifyHint: '서버가 같은 번들을 다시 올려 서명 오류가 없는지 확인합니다.',
      };
    case 'G-FORMS':
      return {
        guideId: id,
        title: '정책 설문·등록정보 완료',
        instructions: guideBody({
          why: `Play가 정책 설문 또는 스토어 등록정보가 비어 있어 변경 반영을 거부했습니다.${d}`,
          todo: 'Play Console의 "앱 콘텐츠"와 "스토어 등록정보"에서 거부 사유로 표시된 항목을 완료합니다.',
          needs: '개인정보처리방침 URL, 앱 콘텐츠 설문 답변, 스토어 등록정보',
          verify: '콘솔의 해당 항목이 완료 상태이고 "출시 대시보드"에 오류가 없어야 합니다.',
          next: NEXT,
        }),
        verifyHint: '서버가 반영을 다시 시도합니다.',
      };
    case 'G-REVIEW':
      return {
        guideId: id,
        title: '콘솔에서 심사 제출',
        instructions: guideBody({
          why: `심사 중인 변경이 있거나 자동으로 심사에 보낼 수 없어 \`${ctx.track}\` 트랙 변경이 심사에 제출되지 않았습니다.${d}`,
          todo: 'Play Console → 게시 개요에서 대기 중인 변경 사항을 검토하고 "심사를 위해 변경사항 보내기"를 누릅니다. 이미 심사 중이면 끝날 때까지 기다립니다.',
          needs: 'Play Console 접근 권한',
          verify: '게시 개요에 "심사 중" 또는 "게시됨"으로 표시되어야 합니다.',
          next: NEXT,
        }),
        verifyHint: `서버가 \`${ctx.track}\` 트랙에서 versionCode ${ctx.versionCode}를 조회합니다.`,
      };
    case 'G-DRAFT':
      return {
        guideId: id,
        title: '게시 전 앱의 초안 릴리즈 완료',
        instructions: guideBody({
          why: `앱이 아직 게시 전이라 API가 초안(draft) 릴리즈만 허용해 \`${ctx.track}\` 트랙에 초안으로 반영했습니다.${d}`,
          todo: 'Play Console에서 초안 릴리즈를 검토하고 출시를 시작(심사 제출)합니다.',
          needs: 'Play Console 접근 권한',
          verify: `\`${ctx.track}\` 트랙에 versionCode ${ctx.versionCode} 릴리즈가 초안이 아닌 상태여야 합니다.`,
          next: NEXT,
        }),
        verifyHint: '서버가 트랙 상태를 조회합니다.',
      };
    case 'G-VERIFY':
      return {
        guideId: id,
        title: '반영 여부 직접 확인',
        instructions: guideBody({
          why: `업로드 후 서버가 \`${ctx.track}\` 트랙의 versionCode ${ctx.versionCode}를 확인하지 못했습니다(30초·2분·10분 뒤 재조회 모두 실패).${d}`,
          todo: 'Play Console에서 해당 트랙에 이 버전이 반영되었는지 직접 확인합니다.',
          needs: 'Play Console 접근 권한',
          verify: `콘솔의 \`${ctx.track}\` 트랙에 versionCode ${ctx.versionCode}가 있어야 합니다.`,
          next: `${NEXT} 반영되지 않았다면 "취소" 후 더 큰 versionCode로 새 릴리즈를 만드세요.`,
        }),
        verifyHint: '서버가 원격을 다시 조회합니다.',
      };
  }
}

export type DeployFailure =
  { kind: 'manual'; guideId: ManualGuideId; detail: string } | { kind: 'fail'; message: string };

const AUTH_HELP =
  '서비스 계정 키가 폐기되었거나 권한이 부족합니다. Play Console "사용자 및 권한"에서 서비스 계정에 앱 정보 보기·테스트 트랙 출시(프로덕션이면 프로덕션 출시) 권한이 있는지 확인한 뒤 "재시도"하세요(10 9.4절).';

/** 8.4절 "오류 분류" 표 */
export function classifyDeployFailure(kind: PlayErrorKind, message: string): DeployFailure {
  switch (kind) {
    case 'auth':
      return { kind: 'fail', message: `${AUTH_HELP}\n${message}` };
    case 'not_found':
      return { kind: 'manual', guideId: 'G-APP', detail: message };
    case 'signature':
      return { kind: 'manual', guideId: 'G-KEY', detail: message };
    case 'forms':
      return { kind: 'manual', guideId: 'G-FORMS', detail: message };
    case 'in_review':
    case 'not_sendable':
      return { kind: 'manual', guideId: 'G-REVIEW', detail: message };
    default:
      return { kind: 'fail', message };
  }
}

/** 업로드·반영 판정에 쓰는 보관 값 */
export function artifactTarget(rel: ReleaseRow): { relDir: string; sha256: string } | null {
  return rel.artifactPath && rel.artifactSha256
    ? { relDir: rel.artifactPath, sha256: rel.artifactSha256 }
    : null;
}
