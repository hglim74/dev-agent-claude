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

export type ManualGuideId =
  | 'G-NEW'
  | 'G-APR'
  | 'G-ROLLOUT'
  | 'G-SA'
  | 'G-SIGN'
  | 'G-APP'
  | 'G-LISTING'
  | 'G-FORMS'
  | 'G-ACCESS'
  | 'G-DRAFT'
  | 'G-REVIEW'
  | 'G-KEY'
  | 'G-VERIFY';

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
    case 'G-NEW':
      return {
        guideId: id,
        title: '릴리즈 입력',
        instructions: guideBody({
          why: '릴리즈를 시작하려면 버전·트랙·출시 비율·출시 노트가 필요합니다.',
          todo: 'versionName(예 1.2.0), versionCode(이전보다 커야 함), 트랙, 출시 비율(production), ko-KR 출시 노트(1~500자)를 입력합니다.',
          needs: '현재 버전, 직전 릴리즈 이후 바뀐 빌드 파일 목록',
          verify: '저장할 때 서버가 버전 형식·versionCode 증가·태그 중복을 검사합니다.',
          next: '"릴리즈 시작"을 누르면 버전 반영 → 빌드 → 시험 → 배포 승인 요청 순서로 자동 진행합니다.',
        }),
        verifyHint: '저장 시 입력 검증을 통과해야 합니다.',
      };
    case 'G-APR':
      return {
        guideId: id,
        title: '배포 승인 확인 사항',
        instructions: guideBody({
          why: '승인하면 머지·태그 push·Play 업로드가 이어서 실행되고 되돌릴 수 없습니다.',
          todo: [
            `1. 대상 버전·트랙(${ctx.track})·출시 비율 확인`,
            '2. 산출물을 내려받아 기기에서 확인(선택)',
            '3. 출시 노트 오탈자 확인',
            '4. Play Console의 미처리 정책 경고 확인(링크: https://play.google.com/console)',
            '5. 승인하면 머지·태그 push·업로드가 이어서 실행됨을 이해',
          ].join('\n'),
          needs: '산출물 SHA-256, 출시 노트',
          verify: '승인 화면의 대상 버전·commit·SHA-256이 요청과 같아야 합니다.',
          next: '"승인"을 누르세요(재인증 필요). 문제가 있으면 "반려"해 입력을 고친 뒤 다시 시작하세요.',
        }),
        verifyHint: '서버가 승인 기록의 commit·버전·SHA-256 일치를 확인합니다.',
      };
    case 'G-ROLLOUT':
      return {
        guideId: id,
        title: '단계적 출시 조절',
        instructions: guideBody({
          why: '단계적 출시는 서버가 자동으로 올리지 않습니다. 사람이 지표를 보고 단계를 정합니다.',
          todo: 'Play Console의 비정상 종료율·ANR·리뷰를 확인한 뒤 "출시 관리"에서 비율 확대·중단·재개·전체 출시 중 하나를 고릅니다. 권장 단계는 10% → 25% → 50% → 100%이며 단계 사이는 24시간 이상 관찰합니다.',
          needs: 'Play Console 접근 권한',
          verify: '화면에 표시된 현재 비율이 Play의 현재 값과 같아야 실행됩니다.',
          next: '버튼 확인 1회로 서버가 Play에 반영하고 코멘트를 남깁니다.',
        }),
        verifyHint: '실행 직전에 서버가 트랙의 현재 값을 조회해 화면 값과 비교합니다.',
      };
    case 'G-SA':
      return {
        guideId: id,
        title: '서비스 계정 설정',
        instructions: guideBody({
          why: `Play 서비스 계정 키가 없거나 거부되었습니다(미설정·401·403).${d}`,
          todo: 'Google Cloud에서 서비스 계정과 JSON 키를 만들고 Play Console "사용자 및 권한"에서 앱 정보 보기·테스트 트랙 출시(프로덕션이면 프로덕션 출시) 권한을 부여한 뒤, 키 파일을 `~/.config/devserver/` 아래에 600 권한으로 두고 서버에 등록합니다.',
          needs: '서비스 계정 JSON 키 파일',
          verify: 'Play Console 사용자 목록에 서비스 계정이 있어야 합니다.',
          next: '"재시도"를 누르면 서버가 `edits.insert`로 확인하고 이어 갑니다.',
        }),
        verifyHint: '"재시도" 후 `edits.insert`가 성공해야 합니다.',
      };
    case 'G-SIGN':
      return {
        guideId: id,
        title: '업로드 키 설정',
        instructions: guideBody({
          why: '업로드 키(서명 키 저장소)가 설정되지 않아 릴리즈 빌드를 서명할 수 없습니다.',
          todo: '`keytool -genkeypair`로 업로드 키를 만들고 서버에 등록한 뒤 키 저장소를 백업합니다(분실하면 재설정 요청이 필요합니다).',
          needs: '키 저장소(.jks), 별칭, 비밀번호',
          verify: '서버가 `keytool -list`로 키 저장소를 열 수 있어야 합니다.',
          next: '"재시도"를 누르면 서버가 키 저장소를 확인하고 이어 갑니다.',
        }),
        verifyHint: '"재시도" 후 `keytool -list`가 성공해야 합니다.',
      };
    case 'G-LISTING':
      return {
        guideId: id,
        title: '스토어 등록정보 입력',
        instructions: guideBody({
          why: '앱의 첫 출시이거나 마지막 확인이 365일을 넘어 스토어 등록정보 확인이 필요합니다.',
          todo: 'Play Console에서 앱 이름·간단/전체 설명·아이콘·스크린샷·그래픽 이미지·카테고리·연락처·개인정보처리방침 URL을 입력합니다.',
          needs: '디자인 자산, 개인정보처리방침 URL',
          verify: '콘솔의 "스토어 등록정보"가 완료 상태여야 합니다.',
          next: '"완료 알림"을 누르세요. 서버는 이 항목을 확인할 수 없어 "관리자 확인으로 처리"로 기록합니다.',
        }),
        verifyHint: '서버가 확인할 수 없음(관리자 확인으로 처리).',
      };
    case 'G-ACCESS':
      return {
        guideId: id,
        title: '프로덕션 액세스 신청',
        instructions: guideBody({
          why: `\`production\` 트랙에 반영하려면 프로덕션 액세스가 필요합니다.${d}`,
          todo: '개인 개발자 계정이면 테스터 12명 이상이 14일 연속 참여한 비공개 테스트를 마친 뒤 Play Console에서 프로덕션 액세스를 신청하고 승인을 기다립니다(수일 이상 걸릴 수 있음). 요건은 바뀔 수 있습니다.',
          needs: '테스터 목록·참여 링크(서버가 배포하지 않음)',
          verify: '콘솔에서 프로덕션 액세스가 승인 상태여야 합니다.',
          next: NEXT,
        }),
        verifyHint: '완료 알림 후 서버가 트랙 반영을 시도합니다.',
      };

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

export interface GuideCatalogEntry {
  guideId: ManualGuideId;
  /** 발생 조건(10 10.3절) */
  when: string;
  /** 재개 조건 */
  resume: string;
  /** `manual_step` 상태를 쓰는지(승인 전·화면 안내용은 false) */
  blocksTicket: boolean;
}

/** 10 10.3절 가이드 목록과 재개 조건 */
export const GUIDE_CATALOG: readonly GuideCatalogEntry[] = [
  {
    guideId: 'G-NEW',
    when: '릴리즈를 시작할 때',
    resume: '저장 시 입력 검증 통과',
    blocksTicket: false,
  },
  {
    guideId: 'G-APR',
    when: '배포 승인 요청',
    resume: '"승인"(대상 버전·commit·SHA-256 일치)',
    blocksTicket: false,
  },
  {
    guideId: 'G-ROLLOUT',
    when: '단계적 출시 중',
    resume: '버튼 확인 1회(트랙 현재 값이 화면과 같음)',
    blocksTicket: false,
  },
  {
    guideId: 'G-SA',
    when: '서비스 계정 미설정·401·403',
    resume: '"재시도" 후 edits.insert 성공',
    blocksTicket: false,
  },
  {
    guideId: 'G-SIGN',
    when: '업로드 키 미설정',
    resume: '"재시도" 후 keytool -list 성공',
    blocksTicket: false,
  },
  {
    guideId: 'G-APP',
    when: '앱이 Play에 없음',
    resume: '완료 알림 + edits.insert 성공',
    blocksTicket: true,
  },
  {
    guideId: 'G-LISTING',
    when: '최초 출시 또는 확인 만료',
    resume: '완료 알림(서버가 확인할 수 없음)',
    blocksTicket: true,
  },
  {
    guideId: 'G-FORMS',
    when: '최초 출시 또는 설문 누락 거부',
    resume: '완료 알림(이후 거부되면 재생성)',
    blocksTicket: true,
  },
  {
    guideId: 'G-ACCESS',
    when: 'production인데 프로덕션 액세스 없음',
    resume: '완료 알림 + 트랙 반영 성공',
    blocksTicket: true,
  },
  {
    guideId: 'G-DRAFT',
    when: 'draft로 반영',
    resume: '완료 알림 + 트랙 status가 draft가 아님',
    blocksTicket: true,
  },
  {
    guideId: 'G-REVIEW',
    when: '심사 중 변경·자동 심사 제출 불가·반려',
    resume: '완료 알림 + 반영 확인',
    blocksTicket: true,
  },
  {
    guideId: 'G-KEY',
    when: '서명 인증서 불일치·키 분실',
    resume: '완료 알림 후 업로드 재실행',
    blocksTicket: true,
  },
  {
    guideId: 'G-VERIFY',
    when: '반영을 조회할 수 없음',
    resume: '완료 알림(조회 가능하면 8.4절)',
    blocksTicket: true,
  },
];

/** 10 10.2절 템플릿의 제목 줄 + 본문 */
export function renderGuideDoc(
  g: ManualGuide,
  h: { ticketKey: string; packageName: string; versionName: string; versionCode: number | null },
): string {
  const code = h.versionCode !== null ? ` (${h.versionCode})` : '';
  return `## [수동 단계 ${g.guideId}] ${g.title}  (${h.ticketKey} · ${h.packageName} ${h.versionName}${code})\n\n${g.instructions}`;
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

// ───────── 단계적 출시·승격(10 8.5·8.6절) ─────────

export type RolloutAction = 'increase' | 'halt' | 'resume' | 'complete';

export interface RolloutState {
  status: PlayReleaseStatus;
  /** 0 초과 1 이하(`completed`는 1로 본다), 없으면 null */
  userFraction: number | null;
}

export type RolloutCheck =
  | { ok: true; entry: { status: PlayReleaseStatus; userFraction: number | null } }
  | {
      ok: false;
      code: 'action_not_allowed' | 'fraction_not_increased' | 'stale_target';
      message: string;
    };

/** 8.5절 표: 버튼별 조건과 Play에 반영할 값 */
export function checkRollout(
  cur: RolloutState,
  req: { action: RolloutAction; userFraction?: number | undefined },
): RolloutCheck {
  const deny = (message: string): RolloutCheck => ({
    ok: false,
    code: 'action_not_allowed',
    message,
  });
  switch (req.action) {
    case 'increase': {
      if (cur.status !== 'inProgress')
        return deny('단계적 출시 중(inProgress)일 때만 비율을 올릴 수 있습니다.');
      const f = req.userFraction;
      if (f === undefined || !(f > 0 && f < 1)) {
        return deny('비율은 현재보다 크고 100% 미만이어야 합니다(전체 출시는 "전체 출시").');
      }
      if (cur.userFraction !== null && f <= cur.userFraction) {
        return {
          ok: false,
          code: 'fraction_not_increased',
          message: '현재 비율보다 커야 합니다(축소는 제공하지 않습니다).',
        };
      }
      return { ok: true, entry: { status: 'inProgress', userFraction: f } };
    }
    case 'halt':
      if (cur.status !== 'inProgress')
        return deny('진행 중(inProgress)인 출시만 중단할 수 있습니다.');
      return { ok: true, entry: { status: 'halted', userFraction: cur.userFraction } };
    case 'resume':
      if (cur.status !== 'halted') return deny('중단(halted)된 출시만 재개할 수 있습니다.');
      return { ok: true, entry: { status: 'inProgress', userFraction: cur.userFraction } };
    case 'complete':
      if (cur.status !== 'inProgress' && cur.status !== 'halted')
        return deny('진행 중이거나 중단된 출시만 전체 출시로 바꿀 수 있습니다.');
      return { ok: true, entry: { status: 'completed', userFraction: null } };
  }
}

/** 화면의 기대값과 Play 현재 값이 같은지(콘솔에서 바뀌었으면 실행하지 않는다) */
export function sameRolloutState(
  a: RolloutState,
  b: { status: string; userFraction: number | null },
): boolean {
  if (a.status !== b.status) return false;
  const x = a.userFraction ?? null;
  const y = b.userFraction ?? null;
  if (x === null || y === null) return x === y;
  return Math.abs(x - y) < 1e-9;
}

export const TRACK_ORDER: readonly PlayTrackName[] = ['internal', 'alpha', 'beta', 'production'];

/** 8.6절: 승격은 현재 트랙보다 높은 트랙으로만 */
export function isHigherTrack(from: PlayTrackName, to: PlayTrackName): boolean {
  return TRACK_ORDER.indexOf(to) > TRACK_ORDER.indexOf(from);
}

/** 8.5절 권장 단계 */
export const RECOMMENDED_STEPS: readonly number[] = [0.1, 0.25, 0.5, 1];
